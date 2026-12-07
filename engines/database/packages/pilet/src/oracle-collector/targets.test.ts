/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, expect, vi } from 'vitest';
import { newTargetRow } from '../collector-targets';
import {
  DEFAULT_ORACLE_SETTINGS,
  effectiveUsername,
  emptyEndpoint,
  nameOf,
  oracleSteps,
  targetProblems,
  type OracleEndpoint,
  type OracleTargetSettings,
} from './targets';

const SETTINGS: OracleTargetSettings = {
  ...DEFAULT_ORACLE_SETTINGS,
  collectorUsername: 'mat_collector_md',
  collectorPassword: 'Collector_123',
  dbaPassword: 'welcome123',
};

const endpoint = (over: Partial<OracleEndpoint> = {}): OracleEndpoint => ({
  host: 'host.docker.internal',
  port: 1521,
  connectType: 'SERVICE_NAME',
  connectValue: 'FREEPDB1',
  userScope: 'pdb',
  oracleVersion: '12c+',
  ...over,
});

describe('an Oracle row', () => {
  it('is named with its port, so two instances on one host read apart', () => {
    expect(nameOf(endpoint())).toBe('host.docker.internal:1521/FREEPDB1');
    expect(nameOf(endpoint({ port: 1522 }))).toBe(
      'host.docker.internal:1522/FREEPDB1',
    );
  });

  it('starts as a PDB local user on 12c or later, on the port given', () => {
    expect(emptyEndpoint(1522)).toEqual(
      endpoint({ host: '', port: 1522, connectValue: '' }),
    );
  });

  it('names a CDB common user with C##', () => {
    expect(effectiveUsername('mat', 'cdb')).toBe('C##mat');
    expect(effectiveUsername('c##mat', 'cdb')).toBe('c##mat');
    expect(effectiveUsername('mat', 'pdb')).toBe('mat');
  });
});

describe('targetProblems', () => {
  it('accepts filled-in rows', () => {
    expect(
      targetProblems(
        [
          newTargetRow(endpoint()),
          newTargetRow(endpoint({ port: 1522, connectValue: 'MATPDB2' })),
        ],
        SETTINGS,
      ),
    ).toEqual([]);
  });

  it('names what is missing', () => {
    const problems = targetProblems([newTargetRow(endpoint({ host: '' }))], {
      ...SETTINGS,
      collectorPassword: '',
      dbaPassword: '',
    });

    expect(problems).toEqual([
      'Enter the collector username and password.',
      'Enter the DBA username and password.',
      'Row 1: enter the host and the service name or SID.',
    ]);
  });

  it('asks for DBA credentials per row only when they are per row, and never when a DBA creates the user', () => {
    const rows = [newTargetRow(endpoint())];

    expect(
      targetProblems(rows, { ...SETTINGS, dbaPerRow: true, dbaPassword: '' }),
    ).toEqual(['Row 1: enter the DBA username and password.']);
    expect(
      targetProblems(rows, {
        ...SETTINGS,
        userCreation: 'manual',
        dbaPassword: '',
      }),
    ).toEqual([]);
  });

  it('asks for DBA credentials only for the databases created automatically, when chosen per database', () => {
    const automatic = newTargetRow(endpoint(), { userCreation: 'automatic' });
    const manual = newTargetRow(endpoint({ port: 1522 }), {
      userCreation: 'manual',
    });
    const perRow = { ...SETTINGS, creationPerRow: true, dbaPassword: '' };

    expect(targetProblems([manual], perRow)).toEqual([]);
    expect(targetProblems([automatic, manual], perRow)).toEqual([
      'Enter the DBA username and password.',
    ]);
    expect(
      targetProblems([automatic, manual], { ...perRow, dbaPerRow: true }),
    ).toEqual(['Row 1: enter the DBA username and password.']);
  });

  it('follows the shared method, not the row, when it is not chosen per database', () => {
    const manualRow = newTargetRow(endpoint(), { userCreation: 'manual' });

    expect(
      targetProblems([manualRow], { ...SETTINGS, dbaPassword: '' }),
    ).toEqual(['Enter the DBA username and password.']);
  });

  it('refuses the same database twice, but not the same service on another port', () => {
    expect(
      targetProblems(
        [
          newTargetRow(endpoint()),
          newTargetRow(endpoint({ host: 'HOST.docker.internal' })),
          newTargetRow(endpoint({ port: 1522 })),
        ],
        SETTINGS,
      ),
    ).toEqual([
      'Row 2 is the same database as row 1 (HOST.docker.internal:1521/FREEPDB1).',
    ]);
  });

  it('wants at least one database not left out', () => {
    expect(
      targetProblems(
        [{ ...newTargetRow(endpoint()), excluded: true }],
        SETTINGS,
      ),
    ).toEqual(['Add at least one database.']);
  });
});

describe('oracleSteps', () => {
  function client() {
    const oracle = {
      provisionUser: {
        mutate: vi.fn(async () => ({
          success: true,
          username: 'u',
          errors: [] as { code: string; message: string }[],
        })),
      },
      createConnection: { mutate: vi.fn(async () => ({ id: 'new-id' })) },
      updateConnection: { mutate: vi.fn(async () => ({})) },
      testConnection: {
        mutate: vi.fn(async () => ({ lastTestStatus: 'success' })),
      },
      checkPermissions: {
        query: vi.fn(async () => ({
          permissions: [
            { view: 'DBA_TABLES', required: true, granted: true },
            { view: 'DBA_HIST_SNAPSHOT', required: false, granted: false },
            { view: 'V$DATABASE', required: true, granted: false },
          ],
        })),
      },
    };
    return {
      oracle,
      client: { collector: { oracle } } as unknown as Parameters<
        typeof oracleSteps
      >[0],
    };
  }

  it('creates the user with the shared DBA credentials and the row scope', async () => {
    const { oracle, client: c } = client();
    await oracleSteps(c, SETTINGS).provision(
      newTargetRow(endpoint({ userScope: 'cdb' })),
    );

    expect(oracle.provisionUser.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        dbaUsername: 'system',
        dbaPassword: 'welcome123',
        newUsername: 'mat_collector_md',
        userScope: 'cdb',
      }),
    );
  });

  it('uses the row DBA credentials when they are per row', async () => {
    const { oracle, client: c } = client();
    await oracleSteps(c, { ...SETTINGS, dbaPerRow: true }).provision(
      newTargetRow(endpoint(), { dbaUsername: 'sys2', dbaPassword: 'p2' }),
    );

    expect(oracle.provisionUser.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ dbaUsername: 'sys2', dbaPassword: 'p2' }),
    );
  });

  it('carries on when the user exists already', async () => {
    const { oracle, client: c } = client();
    oracle.provisionUser.mutate.mockResolvedValue({
      success: false,
      username: 'u',
      errors: [{ code: 'ORA-01920', message: 'user name conflicts' }],
    });

    await expect(
      oracleSteps(c, SETTINGS).provision(newTargetRow(endpoint())),
    ).resolves.toBeUndefined();
  });

  it('fails with the ORA errors when the user is not created', async () => {
    const { oracle, client: c } = client();
    oracle.provisionUser.mutate.mockResolvedValue({
      success: false,
      username: 'u',
      errors: [
        { code: 'ORA-01920', message: 'user name conflicts' },
        { code: 'ORA-01031', message: 'insufficient privileges' },
      ],
    });

    await expect(
      oracleSteps(c, SETTINGS).provision(newTargetRow(endpoint())),
    ).rejects.toThrow('ORA-01031: insufficient privileges');
  });

  it('creates a connection once and updates it afterwards, as the C## user for a CDB', async () => {
    const { oracle, client: c } = client();
    const s = oracleSteps(c, SETTINGS);

    expect(
      await s.saveConnection(newTargetRow(endpoint({ userScope: 'cdb' }))),
    ).toBe('new-id');
    expect(oracle.createConnection.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'host.docker.internal:1521/FREEPDB1',
        username: 'C##mat_collector_md',
      }),
    );
    expect(
      await s.saveConnection(
        newTargetRow(endpoint(), { connectionId: 'old-id' }),
      ),
    ).toBe('old-id');
    expect(oracle.updateConnection.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'old-id' }),
    );
  });

  it('reads a failed test and the required permissions missing', async () => {
    const { oracle, client: c } = client();
    oracle.testConnection.mutate.mockResolvedValue({
      lastTestStatus: 'failure',
      lastTestError: 'ORA-12541: no listener',
    } as never);
    const s = oracleSteps(c, SETTINGS);

    await expect(s.test('id')).rejects.toThrow('ORA-12541: no listener');
    expect(await s.checkPermissions('id')).toEqual({ missing: ['V$DATABASE'] });
  });
});
