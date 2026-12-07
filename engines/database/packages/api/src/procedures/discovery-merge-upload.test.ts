/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, expect } from 'vitest';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { join } from 'path';
import { discovery, getInventory, uploadInventoryCsv } from './discovery.js';
import { mergeCollectedRecords } from './inventory-merge.js';
import {
  getInventoryDir,
  REVISION_HISTORY_FILENAME,
} from './revision-history-io.js';
import type { IRevisionHistory } from '../schema/revision-history.js';
import {
  TASK_CALLBACK,
  taskCaller,
  useTaskTestEnv,
} from './task-state-store.test-support.js';
import {
  CSV_FIELD_DEFS,
  REQUIRED_CSV_HEADERS,
  type IInventoryRecord,
} from '../schema/inventory.js';
import { buildRequiredOnlyCsv } from './discovery.test-support.js';

const HEADERS = [...REQUIRED_CSV_HEADERS, 'sourceHost', 'cdbName'];

/** An Oracle CSV of `rows` over `headers`, each row setting a few columns. */
const csvOf = (headers: string[], ...rows: Record<string, string>[]) =>
  buildRequiredOnlyCsv(
    headers,
    (h) => CSV_FIELD_DEFS[h]?.type ?? 'string',
    ...rows,
  );

const row = (dbIdentifier: string, sourceHost: string, extra = {}) => ({
  dbIdentifier,
  clusterName: sourceHost,
  sourceHost,
  cdbName: 'CDB1',
  ...extra,
});

describe('a data collector import (merge)', () => {
  useTaskTestEnv();
  const caller = taskCaller({
    init: discovery,
    upload: uploadInventoryCsv,
    get: getInventory,
  });

  async function start() {
    const token = randomUUID();
    const migrationId = randomUUID();
    await caller.init({
      token,
      callback: TASK_CALLBACK,
      migrationId,
      activityId: 'Activity_discovery',
      input: { sourceEngine: 'oracle' },
    });
    return { token, migrationId };
  }

  const upload = (
    token: string,
    csvContent: string,
    mode?: 'replace' | 'merge',
  ) =>
    caller.upload({
      token,
      csvContent,
      fileName: 'collection.csv',
      comment: 'collect',
      ...(mode ? { mode } : {}),
    });

  const identifiers = async (token: string) =>
    (await caller.get({ token })).records.map((r) => r.dbIdentifier);

  it('keeps the databases the inventory already has and adds the new ones', async () => {
    const { token } = await start();
    await upload(token, csvOf(HEADERS, row('PDB_A', 'host-a')), 'merge');

    const result = await upload(
      token,
      csvOf(HEADERS, row('PDB_B', 'host-b'), row('PDB_C', 'host-b')),
      'merge',
    );

    expect(await identifiers(token)).toEqual(['PDB_A', 'PDB_B', 'PDB_C']);
    expect(result).toMatchObject({
      recordCount: 3,
      addedCount: 2,
      updatedCount: 0,
    });
  });

  it('still replaces the inventory on a manual upload', async () => {
    const { token } = await start();
    await upload(token, csvOf(HEADERS, row('PDB_A', 'host-a')), 'merge');

    await upload(token, csvOf(HEADERS, row('PDB_B', 'host-b')));

    expect(await identifiers(token)).toEqual(['PDB_B']);
  });

  it('updates a database collected again in place, keeping answers the collection has no column for', async () => {
    const { token } = await start();
    await upload(
      token,
      csvOf(
        [...HEADERS, 'isIsvCotsApplication', 'note'],
        row('PDB_A', 'host-a', { isIsvCotsApplication: 'Y', note: 'keep' }),
        row('PDB_B', 'host-a'),
      ),
    );

    const result = await upload(
      token,
      csvOf(HEADERS, row('PDB_A', 'host-a', { tableCount: '42' })),
      'merge',
    );

    const { records } = await caller.get({ token });
    expect(records.map((r) => r.dbIdentifier)).toEqual(['PDB_A', 'PDB_B']);
    const pdbA = records[0] as IInventoryRecord & Record<string, unknown>;
    expect(pdbA.tableCount).toBe(42);
    expect(pdbA.isIsvCotsApplication).toBe(true);
    expect(pdbA.note).toBe('keep');
    expect(result).toMatchObject({ addedCount: 0, updatedCount: 1 });
  });

  it('takes an answer the collection does carry a column for', async () => {
    const { token } = await start();
    const headers = [...HEADERS, 'isIsvCotsApplication'];
    await upload(
      token,
      csvOf(headers, row('PDB_A', 'host-a', { isIsvCotsApplication: 'Y' })),
    );

    await upload(
      token,
      csvOf(headers, row('PDB_A', 'host-a', { isIsvCotsApplication: 'N' })),
      'merge',
    );

    const [pdbA] = (await caller.get({ token })).records;
    expect(pdbA.isIsvCotsApplication).toBe(false);
  });

  it('leaves out a database that shares its identifier with one on another host', async () => {
    const { token } = await start();
    await upload(token, csvOf(HEADERS, row('ORCL', 'host-a')), 'merge');

    const result = await upload(
      token,
      csvOf(HEADERS, row('ORCL', 'host-b'), row('PDB_B', 'host-b')),
      'merge',
    );

    const { records } = await caller.get({ token });
    expect(records.map((r) => [r.dbIdentifier, r.sourceHost])).toEqual([
      ['ORCL', 'host-a'],
      ['PDB_B', 'host-b'],
    ]);
    expect(result.warnings).toEqual([
      expect.stringMatching(/'ORCL' on host-b .* host-a.*not imported/),
    ]);
  });

  it('leaves out a same-named database on another port of the same host', async () => {
    const { token } = await start();
    const headers = [...HEADERS, 'sourcePort'];
    await upload(
      token,
      csvOf(headers, row('ORCL', 'host-a', { sourcePort: '1521' })),
      'merge',
    );

    const result = await upload(
      token,
      csvOf(
        headers,
        row('ORCL', 'host-a', { sourcePort: '1522' }),
        row('PDB_B', 'host-a', { sourcePort: '1522' }),
      ),
      'merge',
    );

    const { records } = await caller.get({ token });
    expect(records.map((r) => [r.dbIdentifier, r.sourcePort])).toEqual([
      ['ORCL', 1521],
      ['PDB_B', 1522],
    ]);
    expect(result.warnings).toEqual([
      expect.stringMatching(
        /'ORCL' on host-a:1522 .* on host-a:1521.*not imported/,
      ),
    ]);
  });

  it('refuses an import whose every database conflicts, changing nothing', async () => {
    const { token } = await start();
    await upload(token, csvOf(HEADERS, row('ORCL', 'host-a')), 'merge');

    const message = await upload(
      token,
      csvOf(HEADERS, row('ORCL', 'host-b')),
      'merge',
    ).then(
      () => 'imported',
      (error: Error) => error.message,
    );

    expect(message).toMatch(/^No database was imported: .*'ORCL' on host-b/);
    expect(await identifiers(token)).toEqual(['ORCL']);
  });

  it('records the revision as a collector import, with changes only for the uploaded databases', async () => {
    const { token, migrationId } = await start();
    await upload(token, csvOf(HEADERS, row('PDB_A', 'host-a')), 'merge');
    await upload(token, csvOf(HEADERS, row('PDB_B', 'host-b')), 'merge');

    // Read the file itself: a new database's changes have no previous value,
    // which the history schema refuses, so loadRevisionHistory reads it as
    // empty.
    const history = JSON.parse(
      await fs.readFile(
        join(getInventoryDir(migrationId), REVISION_HISTORY_FILENAME),
        'utf-8',
      ),
    ) as IRevisionHistory;
    const last = history.entries[history.entries.length - 1];
    expect(last.editSource).toBe('collector_import');
    expect(
      last.recordChanges.map((c) => [c.recordIndex, c.dbIdentifier]),
    ).toEqual([[1, 'PDB_B']]);
  });
});

describe('mergeCollectedRecords', () => {
  const record = (fields: Partial<IInventoryRecord>) =>
    ({
      dbIdentifier: 'PDB_A',
      sourceHost: 'host-a',
      ...fields,
    }) as IInventoryRecord;

  it('keeps the assessment results of a database collected again', () => {
    const { records } = mergeCollectedRecords(
      [record({ assessmentStatus: 'completed', tableCount: 1 })],
      [record({ tableCount: 2 })],
      new Set(['dbIdentifier', 'sourceHost', 'tableCount']),
    );

    expect(records).toEqual([
      expect.objectContaining({ assessmentStatus: 'completed', tableCount: 2 }),
    ]);
  });

  it('treats a host differing only in case as the same database', () => {
    const { updatedCount, conflicts } = mergeCollectedRecords(
      [record({})],
      [record({ sourceHost: 'HOST-A' })],
      new Set(),
    );

    expect([updatedCount, conflicts]).toEqual([1, []]);
  });

  it('refuses a database on another port of the same host', () => {
    const { records, updatedCount, conflicts } = mergeCollectedRecords(
      [record({ sourcePort: 1521, tableCount: 72 })],
      [record({ sourcePort: 1522, tableCount: 0 })],
      new Set(),
    );

    expect(updatedCount).toBe(0);
    expect(records).toEqual([
      expect.objectContaining({ sourcePort: 1521, tableCount: 72 }),
    ]);
    expect(conflicts).toEqual([
      expect.stringContaining("'PDB_A' on host-a:1522"),
    ]);
  });

  it('updates the same database on the same port', () => {
    const { updatedCount, conflicts } = mergeCollectedRecords(
      [record({ sourcePort: 1521 })],
      [record({ sourcePort: 1521 })],
      new Set(),
    );

    expect([updatedCount, conflicts]).toEqual([1, []]);
  });

  it('matches a record saved without a port, and fills its port in', () => {
    const { records, updatedCount, conflicts } = mergeCollectedRecords(
      [record({})],
      [record({ sourcePort: 1522 })],
      new Set(),
    );

    expect([updatedCount, conflicts]).toEqual([1, []]);
    expect(records[0].sourcePort).toBe(1522);
  });

  it('refuses a different identifier that gives the same resource name', () => {
    const { records, conflicts } = mergeCollectedRecords(
      [record({ dbIdentifier: 'pdb_a' })],
      [record({ dbIdentifier: 'PDB_A' })],
      new Set(),
    );

    expect(records.map((r) => r.dbIdentifier)).toEqual(['pdb_a']);
    expect(conflicts).toEqual([
      expect.stringContaining(
        "'PDB_A' gives the same AWS resource name as 'pdb_a'",
      ),
    ]);
  });
});
