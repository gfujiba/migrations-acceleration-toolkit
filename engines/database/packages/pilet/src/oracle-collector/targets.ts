/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * The Oracle collector's side of the shared target rows: what a row holds,
 * the settings its rows share, and the engine calls that prepare one.
 */
import type { createEngineDatabaseApiClient } from '../api-client';
import {
  creationFor,
  type PrepareSteps,
  type TargetRow,
  type UserCreation,
} from '../collector-targets';

export type UserScope = 'pdb' | 'cdb';
export type OracleVersion = '11g' | '12c+';
export type ConnectType = 'SERVICE_NAME' | 'SID';

/** One Oracle database to collect. */
export interface OracleEndpoint {
  host: string;
  port: number;
  connectType: ConnectType;
  connectValue: string;
  userScope: UserScope;
  oracleVersion: OracleVersion;
}

/** What every row shares unless the row says otherwise. */
export interface OracleTargetSettings {
  collectorUsername: string;
  collectorPassword: string;
  userCreation: UserCreation;
  /** The creation method is chosen per row instead of once. */
  creationPerRow: boolean;
  dbaUsername: string;
  dbaPassword: string;
  /** DBA credentials are entered per row instead of once. */
  dbaPerRow: boolean;
  skipPdbDiscovery: boolean;
}

export const DEFAULT_ORACLE_SETTINGS: OracleTargetSettings = {
  collectorUsername: 'mat_collector',
  collectorPassword: '',
  userCreation: 'automatic',
  creationPerRow: false,
  dbaUsername: 'system',
  dbaPassword: '',
  dbaPerRow: false,
  skipPdbDiscovery: false,
};

export type OracleRow = TargetRow<OracleEndpoint>;

/** A new row: a PDB local user on Oracle 12c or later unless changed. */
export function emptyEndpoint(port = 1521): OracleEndpoint {
  return {
    host: '',
    port,
    connectType: 'SERVICE_NAME',
    connectValue: '',
    userScope: 'pdb',
    oracleVersion: '12c+',
  };
}

/** `host:port/service`, so the same host's instances read apart. */
export function nameOf(endpoint: OracleEndpoint): string {
  return `${endpoint.host}:${endpoint.port}/${endpoint.connectValue}`;
}

export function sameDatabase(a: OracleEndpoint, b: OracleEndpoint): boolean {
  return (
    a.host.trim().toLowerCase() === b.host.trim().toLowerCase() &&
    a.port === b.port &&
    a.connectType === b.connectType &&
    a.connectValue.trim().toLowerCase() === b.connectValue.trim().toLowerCase()
  );
}

/** A CDB common user is named with the `C##` prefix Oracle requires. */
export function effectiveUsername(username: string, scope: UserScope): string {
  const name = username || 'mat_collector';
  if (scope !== 'cdb' || name.toUpperCase().startsWith('C##')) return name;
  return `C##${name}`;
}

// ─── Checks before preparing ─────────────────────────────────────────────────

/**
 * Why the rows cannot be prepared yet, one sentence each, or none. The same
 * database listed twice is one of them: it would be collected twice.
 */
export function targetProblems(
  rows: ReadonlyArray<OracleRow>,
  settings: OracleTargetSettings,
): string[] {
  const problems: string[] = [];
  const included = rows.filter((r) => !r.excluded);
  if (included.length === 0) problems.push('Add at least one database.');
  if (!settings.collectorUsername.trim() || !settings.collectorPassword) {
    problems.push('Enter the collector username and password.');
  }
  const automatic = (row: OracleRow) =>
    creationFor(row, settings.userCreation, settings.creationPerRow) ===
    'automatic';
  if (included.some(automatic) && !settings.dbaPerRow) {
    if (!settings.dbaUsername.trim() || !settings.dbaPassword) {
      problems.push('Enter the DBA username and password.');
    }
  }
  included.forEach((row, i) => {
    const { host, connectValue, port } = row.endpoint;
    const label = `Row ${i + 1}`;
    if (!host.trim() || !connectValue.trim()) {
      problems.push(`${label}: enter the host and the service name or SID.`);
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      problems.push(`${label}: the port must be 1 to 65535.`);
    }
    if (automatic(row) && settings.dbaPerRow) {
      if (!row.dbaUsername?.trim() || !row.dbaPassword) {
        problems.push(`${label}: enter the DBA username and password.`);
      }
    }
  });
  included.forEach((row, i) => {
    const first = included.findIndex((r) =>
      sameDatabase(r.endpoint, row.endpoint),
    );
    if (first < i) {
      problems.push(
        `Row ${i + 1} is the same database as row ${first + 1} (${nameOf(row.endpoint)}).`,
      );
    }
  });
  return problems;
}

// ─── Engine calls ────────────────────────────────────────────────────────────

type ApiClient = ReturnType<typeof createEngineDatabaseApiClient>;

function errorsText(
  errors: ReadonlyArray<{ code: string; message: string }>,
): string {
  return errors.map((e) => `${e.code}: ${e.message}`).join('; ');
}

/** ORA-01920: the user name conflicts with an existing user. */
const USER_EXISTS_CODES: ReadonlySet<string> = new Set(['ORA-01920']);

function onlyAlreadyExists(errors: ReadonlyArray<{ code: string }>): boolean {
  return (
    errors.length > 0 && errors.every((e) => USER_EXISTS_CODES.has(e.code))
  );
}

/** The engine calls that prepare one Oracle database. */
export function oracleSteps(
  client: ApiClient,
  settings: OracleTargetSettings,
): PrepareSteps<OracleEndpoint> {
  const api = client.collector.oracle;
  return {
    async provision(row) {
      const e = row.endpoint;
      const result = await api.provisionUser.mutate({
        dbaUsername: settings.dbaPerRow
          ? (row.dbaUsername ?? '')
          : settings.dbaUsername,
        dbaPassword: settings.dbaPerRow
          ? (row.dbaPassword ?? '')
          : settings.dbaPassword,
        host: e.host.trim(),
        port: e.port,
        connectType: e.connectType,
        connectValue: e.connectValue.trim(),
        newUsername: settings.collectorUsername.trim(),
        newPassword: settings.collectorPassword,
        userScope: e.userScope,
        oracleVersion: e.oracleVersion,
      });
      // A user already there is no failure: the connection test then shows
      // whether its password is the one given, and the permission check
      // whether it has the grants.
      if (!result.success && !onlyAlreadyExists(result.errors)) {
        throw new Error(errorsText(result.errors) || 'User creation failed');
      }
    },
    async saveConnection(row) {
      const e = row.endpoint;
      const details = {
        name: nameOf(e),
        host: e.host.trim(),
        port: e.port,
        connectType: e.connectType,
        connectValue: e.connectValue.trim(),
        username: effectiveUsername(
          settings.collectorUsername.trim(),
          e.userScope,
        ),
        password: settings.collectorPassword,
        oracleVersion: e.oracleVersion,
        skipPdbDiscovery: settings.skipPdbDiscovery,
      };
      if (row.connectionId) {
        await api.updateConnection.mutate({ id: row.connectionId, ...details });
        return row.connectionId;
      }
      const created = await api.createConnection.mutate(details);
      return created.id;
    },
    async test(connectionId) {
      const result = await api.testConnection.mutate({ id: connectionId });
      if (result.lastTestStatus !== 'success') {
        throw new Error(result.lastTestError || 'Connection test failed');
      }
    },
    async checkPermissions(connectionId) {
      const result = await api.checkPermissions.query({ connectionId });
      return {
        missing: result.permissions
          .filter((p) => p.required && !p.granted)
          .map((p) => p.view),
      };
    },
  };
}
