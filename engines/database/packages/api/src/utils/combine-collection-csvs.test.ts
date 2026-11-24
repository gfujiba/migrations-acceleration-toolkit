/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { combineConnectionCsvs } from './combine-collection-csvs.js';
import { parseCsv } from '../oracle-collector/csv-merger.js';

describe('combineConnectionCsvs', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'combine-csv-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function file(name: string, content: string): Promise<string> {
    const filePath = path.join(dir, name);
    await fs.writeFile(filePath, content);
    return filePath;
  }

  it('lines up connections whose columns differ by name', async () => {
    const a = await file(
      'a.csv',
      'dbIdentifier,clusterName,featureUsage\nPDB_A,host-a,"Partitioning, OLAP"\n',
    );
    const b = await file(
      'b.csv',
      'clusterName,dbIdentifier,sourceHost\nhost-b,ORCL,10.0.0.2\n',
    );

    const out = await combineConnectionCsvs(
      [
        { connectionId: 'conn-a', filePath: a },
        { connectionId: 'conn-b', filePath: b },
      ],
      path.join(dir, 'collection.csv'),
    );

    const { headers, rows } = parseCsv(await fs.readFile(out, 'utf-8'));
    expect(headers).toEqual([
      'dbIdentifier',
      'clusterName',
      'featureUsage',
      'sourceHost',
      'collectorConnectionId',
    ]);
    expect(rows).toEqual([
      ['PDB_A', 'host-a', 'Partitioning, OLAP', '', 'conn-a'],
      ['ORCL', 'host-b', '', '10.0.0.2', 'conn-b'],
    ]);
  });

  it('writes the header alone when no connection has a row', async () => {
    const a = await file('a.csv', 'dbIdentifier,clusterName\n');

    const out = await combineConnectionCsvs(
      [{ connectionId: 'conn-a', filePath: a }],
      path.join(dir, 'collection.csv'),
    );

    expect(await fs.readFile(out, 'utf-8')).toBe(
      'dbIdentifier,clusterName,collectorConnectionId\n',
    );
  });
});
