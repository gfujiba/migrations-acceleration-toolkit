/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import type {
  IGenerateUserScriptInput,
  IProvisionUserInput,
  IProvisionResult,
  IUserScope,
} from '../schema/oracle-collector.js';
import { buildConnectString } from './sqlplus-executor.js';
import { runSqlInline } from './collector-sqlplus.js';

// ─── CDB Common User Helper ─────────────────────────────────────────────────

const CDB_PREFIX = 'C##';

export function getEffectiveUsername(
  username: string,
  userScope: IUserScope,
): string {
  if (userScope !== 'cdb') {
    return username;
  }
  const upper = username.toUpperCase();
  if (upper.startsWith(CDB_PREFIX)) {
    return username;
  }
  return `${CDB_PREFIX}${username}`;
}

// ─── Script Generation ──────────────────────────────────────────────────────

export function generateUserCreationScript(
  input: IGenerateUserScriptInput,
): string {
  const {
    username,
    password,
    userScope = 'pdb',
    oracleVersion = '12c+',
  } = input;
  const effectiveName = getEffectiveUsername(username, userScope);
  const containerClause = userScope === 'cdb' ? ' CONTAINER=ALL' : '';

  const lines = [
    `-- Create the data collector user`,
    `CREATE USER ${effectiveName} IDENTIFIED BY "${password}";`,
    '',
    `-- Grant session and dictionary access`,
    `GRANT CREATE SESSION TO ${effectiveName}${containerClause};`,
    `GRANT SELECT ANY DICTIONARY TO ${effectiveName}${containerClause};`,
  ];

  // SET CONTAINER privilege only exists in 12c+ (CDB/PDB architecture)
  if (oracleVersion !== '11g') {
    lines.push(`GRANT SET CONTAINER TO ${effectiveName}${containerClause};`);
  }

  lines.push('EXIT;');

  return lines.join('\n');
}

// ─── Auto Provisioning ──────────────────────────────────────────────────────

function enrichErrorMessages(
  errors: ReadonlyArray<{ readonly code: string; readonly message: string }>,
  userScope: IUserScope,
): Array<{ code: string; message: string }> {
  return errors.map((e) => {
    if (e.code === 'ORA-01017') {
      return {
        code: e.code,
        message:
          'Invalid DBA credentials. Verify the DBA username and password are correct.',
      };
    }
    if (e.code === 'ORA-65096') {
      if (userScope === 'cdb') {
        return {
          code: e.code,
          message:
            'Cannot create a common user in the CDB root. ' +
            'Verify the username starts with C## and the Service Name points to the CDB root.',
        };
      }
      return {
        code: e.code,
        message:
          'Cannot create a local user in the CDB root container. ' +
          'Change the Service Name to a PDB (e.g. FREEPDB1) instead of the CDB root, ' +
          'or switch to CDB common user mode to create a C## user in the CDB root.',
      };
    }
    if (e.code === 'ORA-12162' || e.code === 'ORA-12154') {
      return {
        code: e.code,
        message:
          'Could not resolve the service name. Verify the host, port, and service name are correct.',
      };
    }
    return { code: e.code, message: e.message };
  });
}

export async function provisionUser(
  input: IProvisionUserInput,
): Promise<IProvisionResult> {
  const userScope = input.userScope ?? 'pdb';
  const oracleVersion = input.oracleVersion ?? '12c+';
  const effectiveName = getEffectiveUsername(input.newUsername, userScope);

  const connectString = buildConnectString(
    input.dbaUsername,
    input.dbaPassword,
    input.host,
    input.port,
    input.connectType,
    input.connectValue,
  );

  const sql = generateUserCreationScript({
    username: input.newUsername,
    password: input.newPassword,
    userScope,
    oracleVersion,
  });

  const result = await runSqlInline(connectString, sql, { timeout: 30_000 });

  if (result.errors.length === 0) {
    return {
      success: true,
      username: effectiveName,
      errors: [],
    };
  }

  // Deduplicate errors (SQL*Plus retries can produce duplicates)
  const seen = new Set<string>();
  const uniqueErrors = result.errors.filter((e) => {
    const key = `${e.code}:${e.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // Filter out SP2-0306/SP2-0157 noise from retry behavior
  const meaningfulErrors = uniqueErrors.filter(
    (e) => e.code !== 'SP2-0306' && e.code !== 'SP2-0157',
  );

  return {
    success: false,
    username: effectiveName,
    errors: enrichErrorMessages(
      meaningfulErrors.length > 0 ? meaningfulErrors : uniqueErrors,
      userScope,
    ),
  };
}
