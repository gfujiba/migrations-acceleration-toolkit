/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import path from 'node:path';
import type { IEnvironmentInfo, IPdbInfo } from '../schema/oracle-collector.js';
import { getConnection } from './connection-manager.js';
import { credentialStore } from './credential-store.js';
import { buildConnectString } from './sqlplus-executor.js';
import { runSqlFile } from './collector-sqlplus.js';
import { formatSqlErrors } from '../utils/errors.js';

// ─── SQL File Selection ─────────────────────────────────────────────────────

const DISCOVERY_FILES: Record<'11g' | '12c+', string> = {
  '11g': 'discovery_11g.sql',
  '12c+': 'discovery_12c.sql',
};

function getDiscoveryScriptPath(oracleVersion: '11g' | '12c+'): string {
  return path.join(__dirname, 'scripts', DISCOVERY_FILES[oracleVersion]);
}

// ─── Output Parsing ─────────────────────────────────────────────────────────

export function parseDiscoveryOutput(
  stdout: string,
  skipPdbDiscovery: boolean,
): IEnvironmentInfo {
  const kvMap = new Map<string, string>();
  const pdbs: IPdbInfo[] = [];

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();

    if (line.startsWith('PDB=')) {
      if (skipPdbDiscovery) {
        continue;
      }
      const pdbValue = line.slice(4);
      const parts = pdbValue.split('|');
      if (parts.length >= 3) {
        pdbs.push({
          name: parts[0],
          conId: parseInt(parts[1], 10),
          openMode: parts[2],
        });
      }
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx > 0) {
      const key = line.slice(0, eqIdx);
      const value = line.slice(eqIdx + 1);
      kvMap.set(key, value);
    }
  }

  const version = kvMap.get('VERSION') ?? '';
  const instanceName = kvMap.get('INSTANCE_NAME') ?? '';
  const hostName = kvMap.get('HOST_NAME') ?? '';
  const databaseName = kvMap.get('DATABASE_NAME') ?? '';
  const cdbValue = (kvMap.get('CDB') ?? 'NO').toUpperCase();
  const isCdb = cdbValue === 'YES';
  const clusterDb = (kvMap.get('CLUSTER_DATABASE') ?? 'FALSE').toUpperCase();
  const isRac = clusterDb === 'TRUE';
  const nodeCount = parseInt(kvMap.get('NODE_COUNT') ?? '1', 10) || 1;
  const diagPack = (kvMap.get('DIAGNOSTICS_PACK') ?? 'FALSE').toUpperCase();
  const hasAwr = diagPack === 'TRUE';
  const awrRetentionRaw = kvMap.get('AWR_RETENTION');
  const awrRetentionDays =
    awrRetentionRaw != null && awrRetentionRaw !== ''
      ? parseInt(awrRetentionRaw, 10)
      : null;

  return {
    version,
    instanceName,
    hostName,
    databaseName,
    isCdb,
    isRac,
    nodeCount,
    hasAwr,
    awrRetentionDays,
    pdbs,
  };
}

// ─── Public API ─────────────────────────────────────────────────────────────

export async function discoverEnvironment(input: {
  readonly connectionId: string;
  readonly timeout?: number;
}): Promise<IEnvironmentInfo> {
  const config = await getConnection(input.connectionId);
  const creds = await credentialStore.getCredentials(input.connectionId);

  const connectString = buildConnectString(
    creds.username,
    creds.password,
    config.host,
    config.port,
    config.connectType,
    config.connectValue,
  );

  const scriptPath = getDiscoveryScriptPath(config.oracleVersion);
  const result = await runSqlFile(connectString, scriptPath, {
    timeout: input.timeout ?? 30_000,
  });

  // Check for fatal connection errors (not ignorable SQLERROR from optional views)
  const fatalErrors = result.errors.filter(
    (e) =>
      e.code === 'ORA-01017' ||
      e.code === 'ORA-12154' ||
      e.code === 'ORA-12541' ||
      e.code === 'ORA-12170',
  );

  if (fatalErrors.length > 0) {
    throw new Error(
      `Environment discovery failed: ${formatSqlErrors(fatalErrors)}`,
    );
  }

  return parseDiscoveryOutput(result.stdout, config.skipPdbDiscovery);
}
