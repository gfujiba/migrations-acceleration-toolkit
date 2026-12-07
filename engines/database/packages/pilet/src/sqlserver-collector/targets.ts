/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * The SQL Server collector's side of the shared target rows: what a row
 * holds, the settings its rows share, and the engine calls that prepare one.
 */
import type { createEngineDatabaseApiClient } from '../api-client';
import {
  creationFor,
  type PrepareSteps,
  type TargetRow,
  type UserCreation,
} from '../collector-targets';

/** One SQL Server instance to collect. */
export interface SqlServerEndpoint {
  host: string;
  port: number;
  /** Empty for the default instance. */
  instanceName: string;
}

/** What every row shares unless the row says otherwise. */
export interface SqlServerTargetSettings {
  collectorUsername: string;
  collectorPassword: string;
  userCreation: UserCreation;
  /** The creation method is chosen per row instead of once. */
  creationPerRow: boolean;
  adminUsername: string;
  adminPassword: string;
  /** Administrator credentials are entered per row instead of once. */
  adminPerRow: boolean;
  encrypt: boolean;
  trustServerCertificate: boolean;
}

export const DEFAULT_SQLSERVER_SETTINGS: SqlServerTargetSettings = {
  collectorUsername: 'mat_collector',
  collectorPassword: '',
  userCreation: 'automatic',
  creationPerRow: false,
  adminUsername: 'sa',
  adminPassword: '',
  adminPerRow: false,
  encrypt: true,
  trustServerCertificate: true,
};

export type SqlServerRow = TargetRow<SqlServerEndpoint>;

export function emptyEndpoint(port = 1433): SqlServerEndpoint {
  return { host: '', port, instanceName: '' };
}

/** `host\instance` for a named instance, `host:port` for the default one. */
export function nameOf(endpoint: SqlServerEndpoint): string {
  return endpoint.instanceName
    ? `${endpoint.host}\\${endpoint.instanceName}`
    : `${endpoint.host}:${endpoint.port}`;
}

export function sameDatabase(
  a: SqlServerEndpoint,
  b: SqlServerEndpoint,
): boolean {
  return (
    a.host.trim().toLowerCase() === b.host.trim().toLowerCase() &&
    a.port === b.port &&
    a.instanceName.trim().toLowerCase() === b.instanceName.trim().toLowerCase()
  );
}

// ─── Checks before preparing ─────────────────────────────────────────────────

/** Why the rows cannot be prepared yet, one sentence each, or none. */
export function targetProblems(
  rows: ReadonlyArray<SqlServerRow>,
  settings: SqlServerTargetSettings,
): string[] {
  const problems: string[] = [];
  const included = rows.filter((r) => !r.excluded);
  if (included.length === 0) problems.push('Add at least one server.');
  if (!settings.collectorUsername.trim() || !settings.collectorPassword) {
    problems.push('Enter the collector username and password.');
  }
  const automatic = (row: SqlServerRow) =>
    creationFor(row, settings.userCreation, settings.creationPerRow) ===
    'automatic';
  if (included.some(automatic) && !settings.adminPerRow) {
    if (!settings.adminUsername.trim() || !settings.adminPassword) {
      problems.push('Enter the administrator username and password.');
    }
  }
  included.forEach((row, i) => {
    const label = `Row ${i + 1}`;
    if (!row.endpoint.host.trim()) problems.push(`${label}: enter the host.`);
    const { port } = row.endpoint;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      problems.push(`${label}: the port must be 1 to 65535.`);
    }
    if (automatic(row) && settings.adminPerRow) {
      if (!row.dbaUsername?.trim() || !row.dbaPassword) {
        problems.push(
          `${label}: enter the administrator username and password.`,
        );
      }
    }
  });
  included.forEach((row, i) => {
    const first = included.findIndex((r) =>
      sameDatabase(r.endpoint, row.endpoint),
    );
    if (first < i) {
      problems.push(
        `Row ${i + 1} is the same server as row ${first + 1} (${nameOf(row.endpoint)}).`,
      );
    }
  });
  return problems;
}

// ─── Engine calls ────────────────────────────────────────────────────────────

/** Msg 15025: the login exists. Msg 15023: the database user exists. */
const LOGIN_EXISTS_CODES: ReadonlySet<string> = new Set([
  'Msg 15025',
  'Msg 15023',
]);

type ApiClient = ReturnType<typeof createEngineDatabaseApiClient>;

/**
 * The engine calls that prepare one SQL Server instance. The row's
 * `dbaUsername` / `dbaPassword` hold its administrator credentials.
 */
export function sqlServerSteps(
  client: ApiClient,
  settings: SqlServerTargetSettings,
): PrepareSteps<SqlServerEndpoint> {
  const api = client.collector.sqlServer;
  return {
    async provision(row) {
      const e = row.endpoint;
      const result = await api.provisionUser.mutate({
        adminUsername: settings.adminPerRow
          ? (row.dbaUsername ?? '')
          : settings.adminUsername,
        adminPassword: settings.adminPerRow
          ? (row.dbaPassword ?? '')
          : settings.adminPassword,
        host: e.host.trim(),
        port: e.port,
        instanceName: e.instanceName.trim() || undefined,
        encrypt: settings.encrypt,
        trustServerCertificate: settings.trustServerCertificate,
        newUsername: settings.collectorUsername.trim(),
        newPassword: settings.collectorPassword,
      });
      // A login already there is no failure: the connection test then shows
      // whether its password is the one given, and the permission check
      // whether it has the grants.
      if (
        !result.success &&
        !(
          result.errors.length > 0 &&
          result.errors.every((e) => LOGIN_EXISTS_CODES.has(e.code))
        )
      ) {
        throw new Error(
          result.errors.map((e) => `${e.code}: ${e.message}`).join('; ') ||
            'Login creation failed',
        );
      }
    },
    async saveConnection(row) {
      const e = row.endpoint;
      const details = {
        name: nameOf(e),
        host: e.host.trim(),
        port: e.port,
        instanceName: e.instanceName.trim() || undefined,
        username: settings.collectorUsername.trim(),
        password: settings.collectorPassword,
        encrypt: settings.encrypt,
        trustServerCertificate: settings.trustServerCertificate,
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
