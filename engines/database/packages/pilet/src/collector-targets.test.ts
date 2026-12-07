/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, expect, vi } from 'vitest';
import {
  creationFor,
  editedRow,
  newTargetRow,
  prepareTarget,
  readyConnectionIds,
  reduceRows,
  rowsToPrepare,
  runWithConcurrency,
  type PrepareSteps,
  type RowUpdate,
  type TargetRow,
} from './collector-targets';

interface Endpoint {
  host: string;
}
const same = (a: Endpoint, b: Endpoint) => a.host === b.host;
const hasHost = (e: Endpoint) => !!e.host;

function steps(overrides: Partial<PrepareSteps<Endpoint>> = {}) {
  return {
    provision: vi.fn(async () => {}),
    saveConnection: vi.fn(async () => 'conn-1'),
    test: vi.fn(async () => {}),
    checkPermissions: vi.fn(async () => ({ missing: [] as string[] })),
    ...overrides,
  };
}

/** Prepare `row`, returning the row with every update applied, and them. */
async function prepared(
  row: TargetRow<Endpoint>,
  creation: 'automatic' | 'manual',
  s: PrepareSteps<Endpoint>,
) {
  const updates: RowUpdate<Endpoint>[] = [];
  await prepareTarget(row, creation, s, (u) => updates.push(u));
  return {
    row: updates.reduce<TargetRow<Endpoint>>((r, u) => ({ ...r, ...u }), row),
    statuses: updates.flatMap((u) => (u.status ? [u.status] : [])),
  };
}

describe('prepareTarget', () => {
  it('creates the user, saves and tests the connection, then checks permissions', async () => {
    const s = steps();
    const { row, statuses } = await prepared(
      newTargetRow({ host: 'a' }),
      'automatic',
      s,
    );

    expect(statuses).toEqual([
      'provisioning',
      'saving',
      'testing',
      'checking',
      'ready',
    ]);
    expect(row).toMatchObject({
      status: 'ready',
      connectionId: 'conn-1',
      userCreated: true,
    });
    expect(s.test).toHaveBeenCalledWith('conn-1');
  });

  it('does not create the user when a DBA creates it', async () => {
    const s = steps();
    const { statuses } = await prepared(
      newTargetRow({ host: 'a' }),
      'manual',
      s,
    );

    expect(s.provision).not.toHaveBeenCalled();
    expect(statuses[0]).toBe('saving');
  });

  it('fails with the phase and the reason, and a retry does not create the user again', async () => {
    const test = vi.fn(async (_connectionId: string): Promise<void> => {
      throw new Error('ORA-01017: invalid username/password');
    });
    const s = steps({ test });
    const first = await prepared(newTargetRow({ host: 'a' }), 'automatic', s);

    expect(first.row).toMatchObject({
      status: 'failed',
      error: 'testing: ORA-01017: invalid username/password',
      userCreated: true,
      connectionId: 'conn-1',
    });

    test.mockResolvedValue(undefined);
    const retry = await prepared(first.row, 'automatic', s);

    expect(s.provision).toHaveBeenCalledTimes(1);
    expect(retry.row.status).toBe('ready');
  });

  it('fails a database missing required permissions, naming them', async () => {
    const s = steps({
      checkPermissions: vi.fn(async () => ({
        missing: ['DBA_TABLES', 'V$DATABASE'],
      })),
    });
    const { row } = await prepared(newTargetRow({ host: 'a' }), 'manual', s);

    expect(row).toMatchObject({
      status: 'failed',
      error: 'Missing required permissions: DBA_TABLES, V$DATABASE',
    });
  });
});

describe('runWithConcurrency', () => {
  it('never runs more than the limit at once, and runs every item', async () => {
    let running = 0;
    let most = 0;
    const done: number[] = [];
    await runWithConcurrency([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      done.push(n);
    });

    expect(most).toBe(3);
    expect(done.sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('keeps going when a task throws', async () => {
    const done: number[] = [];
    await runWithConcurrency([1, 2, 3], 1, async (n) => {
      if (n === 2) throw new Error('boom');
      done.push(n);
    });

    expect(done).toEqual([1, 3]);
  });
});

describe('the rows', () => {
  const a = newTargetRow({ host: 'a' });
  const b = newTargetRow({ host: 'b' });

  it('adds a database once', () => {
    let rows = reduceRows<Endpoint>(
      [],
      { type: 'ADD_ROWS', rows: [a, b] },
      same,
      hasHost,
    );
    rows = reduceRows(
      rows,
      { type: 'ADD_ROWS', rows: [newTargetRow({ host: 'a' })] },
      same,
      hasHost,
    );

    expect(rows.map((r) => r.endpoint.host)).toEqual(['a', 'b']);
  });

  it('adds every empty row, since they are not a database yet', () => {
    const rows = reduceRows<Endpoint>(
      [newTargetRow({ host: '' })],
      { type: 'ADD_ROWS', rows: [newTargetRow({ host: '' })] },
      same,
      hasHost,
    );

    expect(rows).toHaveLength(2);
  });

  it('sends an edited row back to be prepared, keeping its connection', () => {
    const ready: TargetRow<Endpoint> = {
      ...a,
      status: 'ready',
      connectionId: 'conn',
      userCreated: true,
    };

    expect(editedRow(ready, { dbaPassword: 'new' }, same)).toMatchObject({
      status: 'idle',
      connectionId: 'conn',
      userCreated: true,
    });
    expect(
      editedRow(ready, { endpoint: { host: 'elsewhere' } }, same),
    ).toMatchObject({
      status: 'idle',
      connectionId: 'conn',
      userCreated: false,
    });
  });

  it('prepares the rows not ready and not left out, and collects the ready ones', () => {
    const rows: TargetRow<Endpoint>[] = [
      { ...a, status: 'ready', connectionId: '1' },
      { ...b, status: 'failed' },
      { ...newTargetRow({ host: 'c' }), excluded: true },
      {
        ...newTargetRow({ host: 'd' }),
        status: 'ready',
        connectionId: '4',
        excluded: true,
      },
    ];

    expect(rowsToPrepare(rows).map((r) => r.endpoint.host)).toEqual(['b']);
    expect(readyConnectionIds(rows)).toEqual(['1']);
  });
});

describe('creationFor', () => {
  it('takes the row method only when it is chosen per database', () => {
    const row = newTargetRow({ host: 'a' }, { userCreation: 'manual' });

    expect(creationFor(row, 'automatic', true)).toBe('manual');
    expect(creationFor(row, 'automatic', false)).toBe('automatic');
  });

  it('starts a new row as automatic', () => {
    expect(newTargetRow({ host: 'a' }).userCreation).toBe('automatic');
  });
});
