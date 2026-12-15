/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, expect, vi } from 'vitest';
import { newTargetRow } from '../collector-targets';
import {
  DEFAULT_SQLSERVER_SETTINGS,
  nameOf,
  sqlServerSteps,
  targetProblems,
  type SqlServerTargetSettings,
} from './targets';

const SETTINGS: SqlServerTargetSettings = {
  ...DEFAULT_SQLSERVER_SETTINGS,
  collectorPassword: 'Collector_123',
  adminPassword: 'Admin_123',
};

describe('a SQL Server row', () => {
  it('is named host\\instance, or host:port for the default instance', () => {
    expect(nameOf({ host: 'sql1', port: 1433, instanceName: 'PROD' })).toBe(
      'sql1\\PROD',
    );
    expect(nameOf({ host: 'sql1', port: 1434, instanceName: '' })).toBe(
      'sql1:1434',
    );
  });

  it('refuses the same server twice and a row without a host', () => {
    expect(
      targetProblems(
        [
          newTargetRow({ host: 'sql1', port: 1433, instanceName: '' }),
          newTargetRow({ host: 'SQL1', port: 1433, instanceName: '' }),
          newTargetRow({ host: '', port: 1433, instanceName: '' }),
        ],
        SETTINGS,
      ),
    ).toEqual([
      'Row 3: enter the host.',
      'Row 2 is the same server as row 1 (SQL1:1433).',
    ]);
  });

  it('creates the login with the row administrator when it is per row', async () => {
    const provision = vi.fn(async () => ({
      success: true,
      username: 'u',
      errors: [],
    }));
    const client = {
      collector: { sqlServer: { provisionUser: { mutate: provision } } },
    } as unknown as Parameters<typeof sqlServerSteps>[0];

    await sqlServerSteps(client, { ...SETTINGS, adminPerRow: true }).provision(
      newTargetRow(
        { host: 'sql1', port: 1433, instanceName: '' },
        { dbaUsername: 'admin2', dbaPassword: 'p2' },
      ),
    );

    expect(provision).toHaveBeenCalledWith(
      expect.objectContaining({
        adminUsername: 'admin2',
        adminPassword: 'p2',
        instanceName: undefined,
        newUsername: 'mat_collector',
      }),
    );
  });
});
