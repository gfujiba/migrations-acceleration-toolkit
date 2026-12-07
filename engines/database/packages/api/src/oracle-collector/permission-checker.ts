/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import type {
  ICheckPermissionsOutput,
  IPermissionEntry,
} from '../schema/oracle-collector.js';
import { getConnection } from './connection-manager.js';
import { credentialStore } from './credential-store.js';
import { buildConnectString } from './sqlplus-executor.js';
import { runSqlInline } from './collector-sqlplus.js';
import { discoverEnvironment } from './environment-discovery.js';

// ─── Permission Targets ─────────────────────────────────────────────────────

export interface IPermissionTarget {
  readonly view: string;
  readonly purpose: string;
  readonly required: boolean;
}

export const PERMISSION_TARGETS: ReadonlyArray<IPermissionTarget> = [
  { view: 'V$INSTANCE', purpose: 'Instance information', required: true },
  { view: 'V$DATABASE', purpose: 'Database information', required: true },
  { view: 'V$PARAMETER', purpose: 'Parameter detection', required: true },
  { view: 'V$OPTION', purpose: 'Option detection', required: true },
  { view: 'GV$INSTANCE', purpose: 'RAC node detection', required: true },
  { view: 'DBA_TABLES', purpose: 'Table count', required: true },
  { view: 'DBA_VIEWS', purpose: 'View count', required: true },
  { view: 'DBA_INDEXES', purpose: 'Index count', required: true },
  { view: 'DBA_PROCEDURES', purpose: 'Stored procedure count', required: true },
  { view: 'DBA_TRIGGERS', purpose: 'Trigger count', required: true },
  { view: 'DBA_OBJECTS', purpose: 'Object count', required: true },
  { view: 'DBA_DB_LINKS', purpose: 'DB link count', required: true },
  { view: 'DBA_TABLESPACES', purpose: 'Tablespace info', required: true },
  { view: 'DBA_DATA_FILES', purpose: 'Data file info', required: true },
  { view: 'DBA_SYS_PRIVS', purpose: 'Privilege info', required: true },
  {
    view: 'DBA_FEATURE_USAGE_STATISTICS',
    purpose: 'Feature detection',
    required: true,
  },
  { view: 'DBA_REGISTRY', purpose: 'Component registry', required: true },
  { view: 'DBA_SCHEDULER_JOBS', purpose: 'Job count', required: true },
  { view: 'DBA_HIST_SNAPSHOT', purpose: 'AWR snapshots', required: false },
  { view: 'DBA_HIST_WR_CONTROL', purpose: 'AWR retention', required: false },
  { view: 'DBA_HIST_SYSSTAT', purpose: 'AWR sys stats', required: false },
  {
    view: 'DBA_HIST_SYS_TIME_MODEL',
    purpose: 'AWR time model',
    required: false,
  },
  { view: 'DBA_HIST_OSSTAT', purpose: 'AWR OS stats', required: false },
];

// ─── SQL Generation ─────────────────────────────────────────────────────────

export function buildPermissionCheckSql(): string {
  const lines = [
    'SET PAGESIZE 0 FEEDBACK OFF VERIFY OFF HEADING OFF ECHO OFF',
    'WHENEVER SQLERROR CONTINUE',
  ];

  for (const target of PERMISSION_TARGETS) {
    lines.push(
      `PROMPT CHECK_START=${target.view}`,
      `SELECT 'CHECK_OK=${target.view}' FROM DUAL WHERE (SELECT COUNT(*) FROM ${target.view} WHERE ROWNUM = 1) >= 0;`,
    );
  }

  lines.push('EXIT;');
  return lines.join('\n');
}

// ─── Output Parsing ─────────────────────────────────────────────────────────

export function parsePermissionCheckOutput(
  stdout: string,
): ReadonlySet<string> {
  const granted = new Set<string>();

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('CHECK_OK=')) {
      granted.add(line.slice(9));
    }
  }

  return granted;
}

// ─── GRANT Statement Builder ────────────────────────────────────────────────

export function buildMissingGrant(view: string, username: string): string {
  const grantTarget = viewToGrantTarget(view);
  return `GRANT SELECT ON ${grantTarget} TO ${username};`;
}

function viewToGrantTarget(view: string): string {
  // V$XXX -> SYS.V_$XXX, GV$XXX -> SYS.GV_$XXX
  if (view.startsWith('GV$')) {
    return `SYS.GV_$${view.slice(3)}`;
  }
  if (view.startsWith('V$')) {
    return `SYS.V_$${view.slice(2)}`;
  }
  // DBA_* views stay as-is
  return view;
}

// ─── Public API ─────────────────────────────────────────────────────────────

export async function checkPermissions(input: {
  readonly connectionId: string;
}): Promise<ICheckPermissionsOutput> {
  const environment = await discoverEnvironment({
    connectionId: input.connectionId,
  });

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

  const sql = buildPermissionCheckSql();
  const result = await runSqlInline(connectString, sql, { timeout: 30_000 });
  const grantedSet = parsePermissionCheckOutput(result.stdout);

  const permissions: IPermissionEntry[] = PERMISSION_TARGETS.map((target) => ({
    view: target.view,
    purpose: target.purpose,
    required: target.required,
    granted: grantedSet.has(target.view),
  }));

  const allRequiredGranted = permissions
    .filter((p) => p.required)
    .every((p) => p.granted);

  const missingGrants = permissions
    .filter((p) => !p.granted)
    .map((p) => buildMissingGrant(p.view, config.username));

  return {
    environment,
    permissions,
    allRequiredGranted,
    missingGrants,
  };
}
