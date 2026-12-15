/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Unit tests for the collector CSV helpers. `buildImportCsv` is the payload the
 * DB collector's final step uploads to the Discovery inventory, so it is
 * covered here without rendering the wizard.
 */
import { describe, it, expect } from 'vitest';
import {
  buildImportCsv,
  findIdentifierConflicts,
  identifierKey,
  parseCsv,
  rowKeyOf,
  serializeCsv,
  placeOfRow,
  suggestIdentifier,
  type CollectionCsv,
} from './collector-csv';

const ORACLE_CSV: CollectionCsv = {
  headers: ['clusterName', 'dbIdentifier', 'dbEngineVersion'],
  rows: [
    { clusterName: 'host-a', dbIdentifier: 'XEPDB1', dbEngineVersion: '21.0' },
    { clusterName: 'host-b', dbIdentifier: 'ORCLPDB', dbEngineVersion: '19.0' },
  ],
};

describe('parseCsv', () => {
  it('strips surrounding quotes from headers and values', () => {
    const parsed = parseCsv('"a","b"\n"1","2"');
    expect(parsed.headers).toEqual(['a', 'b']);
    expect(parsed.rows).toEqual([{ a: '1', b: '2' }]);
  });

  it('returns no rows for a header-only CSV', () => {
    expect(parseCsv('"a","b"').rows).toEqual([]);
  });

  it('fills missing trailing values with empty strings', () => {
    expect(parseCsv('a,b,c\n1,2').rows).toEqual([{ a: '1', b: '2', c: '' }]);
  });

  it('keeps commas inside a quoted field instead of shifting later columns', () => {
    const parsed = parseCsv(
      'migrationSchemas,featureUsage,haSetup\n"CO, HR, SH","Partitioning, OLAP",none',
    );
    expect(parsed.rows).toEqual([
      {
        migrationSchemas: 'CO, HR, SH',
        featureUsage: 'Partitioning, OLAP',
        haSetup: 'none',
      },
    ]);
  });

  it('unescapes doubled quotes inside a quoted field', () => {
    expect(parseCsv('a,b\n"say ""hi""",2').rows).toEqual([
      { a: 'say "hi"', b: '2' },
    ]);
  });
});

describe('serializeCsv', () => {
  it('quotes every field and escapes embedded quotes', () => {
    const csv = serializeCsv(['a'], [{ a: 'say "hi"' }]);
    expect(csv).toBe('"a"\n"say ""hi"""');
  });

  it('emits an empty field for keys the row does not have', () => {
    expect(serializeCsv(['a', 'b'], [{ a: '1' }])).toBe('"a","b"\n"1",""');
  });
});

describe('buildImportCsv', () => {
  it('appends the targetAWSRegion header and writes the region to every row', () => {
    const csv = buildImportCsv({
      csv: ORACLE_CSV,
      targetRegion: 'ap-northeast-1',
    });

    const parsed = parseCsv(csv);
    expect(parsed.headers).toEqual([
      'clusterName',
      'dbIdentifier',
      'dbEngineVersion',
      'targetAWSRegion',
    ]);
    expect(parsed.rows.map((row) => row.targetAWSRegion)).toEqual([
      'ap-northeast-1',
      'ap-northeast-1',
    ]);
  });

  it('does not duplicate a targetAWSRegion header the collection already has', () => {
    const csv = buildImportCsv({
      csv: {
        headers: ['dbIdentifier', 'targetAWSRegion'],
        rows: [{ dbIdentifier: 'XEPDB1', targetAWSRegion: 'us-west-2' }],
      },
      targetRegion: 'eu-west-1',
    });

    const parsed = parseCsv(csv);
    expect(parsed.headers).toEqual(['dbIdentifier', 'targetAWSRegion']);
    expect(parsed.rows[0].targetAWSRegion).toBe('eu-west-1');
  });

  it('applies cluster-name edits keyed by dbIdentifier', () => {
    const csv = buildImportCsv({
      csv: ORACLE_CSV,
      targetRegion: 'us-east-1',
      clusterNameEdits: { ORCLPDB: 'renamed-cluster' },
    });

    const parsed = parseCsv(csv);
    expect(parsed.rows.map((row) => row.clusterName)).toEqual([
      'host-a',
      'renamed-cluster',
    ]);
  });

  it('keeps an explicitly cleared cluster name empty', () => {
    const csv = buildImportCsv({
      csv: ORACLE_CSV,
      targetRegion: 'us-east-1',
      clusterNameEdits: { XEPDB1: '' },
    });

    expect(parseCsv(csv).rows[0].clusterName).toBe('');
  });

  it('leaves rows untouched apart from the region when no edits are given', () => {
    const csv = buildImportCsv({
      csv: {
        headers: ['Server Name', 'DBCount'],
        rows: [{ 'Server Name': 'sql-01', DBCount: '12' }],
      },
      targetRegion: 'us-east-2',
    });

    expect(parseCsv(csv).rows[0]).toEqual({
      'Server Name': 'sql-01',
      DBCount: '12',
      targetAWSRegion: 'us-east-2',
    });
  });

  it('round-trips a quoted list column through parse and upload', () => {
    const collected = parseCsv(
      'dbIdentifier,migrationSchemas,haSetup\nORCLEE,"CO, HR, SH",none',
    );
    const csv = buildImportCsv({ csv: collected, targetRegion: 'us-east-1' });

    expect(parseCsv(csv).rows[0]).toEqual({
      dbIdentifier: 'ORCLEE',
      migrationSchemas: 'CO, HR, SH',
      haSetup: 'none',
      targetAWSRegion: 'us-east-1',
    });
  });

  it('does not upload the connection column of a combined collection', () => {
    const collected = parseCsv(
      'dbIdentifier,clusterName,collectorConnectionId\nXEPDB1,host-a,conn-1',
    );
    const csv = buildImportCsv({ csv: collected, targetRegion: 'us-east-1' });

    expect(parseCsv(csv).headers).toEqual([
      'dbIdentifier',
      'clusterName',
      'targetAWSRegion',
    ]);
  });

  it('preserves the header row when there is nothing collected', () => {
    const csv = buildImportCsv({
      csv: { headers: ['dbIdentifier'], rows: [] },
      targetRegion: 'us-east-1',
    });

    expect(csv).toBe('"dbIdentifier","targetAWSRegion"');
  });
});

// ─── Rows of several connections ──────────────────────────────────────────────

/** Two instances that each have a FREEPDB1, as the two local containers do. */
const TWO_INSTANCES: CollectionCsv = {
  headers: [
    'clusterName',
    'dbIdentifier',
    'cdbName',
    'sourceHost',
    'collectorConnectionId',
  ],
  rows: [
    {
      clusterName: 'host-a',
      dbIdentifier: 'FREEPDB1',
      cdbName: 'FREE',
      sourceHost: 'host-a',
      collectorConnectionId: 'conn-a',
    },
    {
      clusterName: 'host-b',
      dbIdentifier: 'FREEPDB1',
      cdbName: 'FREE2',
      sourceHost: 'host-b',
      collectorConnectionId: 'conn-b',
    },
    {
      clusterName: 'host-b',
      dbIdentifier: 'MATPDB2',
      cdbName: 'FREE2',
      sourceHost: 'host-b',
      collectorConnectionId: 'conn-b',
    },
  ],
};
const [PDB_A, PDB_B, MATPDB2] = TWO_INSTANCES.rows;

describe('rowKeyOf', () => {
  it('tells apart same-named databases of two connections', () => {
    expect(rowKeyOf(PDB_A)).toBe('conn-a:FREEPDB1');
    expect(rowKeyOf(PDB_B)).toBe('conn-b:FREEPDB1');
  });

  it('is the identifier alone without a connection column', () => {
    expect(rowKeyOf({ dbIdentifier: 'XEPDB1' })).toBe('XEPDB1');
  });
});

describe('identifierKey', () => {
  it("gives the engine's resource name", () => {
    expect(identifierKey('CDB1_Pdb.1')).toBe('cdb1-pdb-1');
    expect(identifierKey('__')).toBe('__');
  });
});

describe('findIdentifierConflicts', () => {
  it('flags both rows of a name two connections share', () => {
    const conflicts = findIdentifierConflicts({ rows: TWO_INSTANCES.rows });

    expect([...conflicts.keys()]).toEqual([
      'conn-a:FREEPDB1',
      'conn-b:FREEPDB1',
    ]);
    expect(conflicts.get('conn-a:FREEPDB1')).toEqual({
      kind: 'duplicate',
      other: 'FREEPDB1',
      suggestion: 'FREE_FREEPDB1',
    });
  });

  it('clears once one of them is renamed', () => {
    const conflicts = findIdentifierConflicts({
      rows: TWO_INSTANCES.rows,
      dbIdentifierEdits: { 'conn-b:FREEPDB1': 'FREE2_FREEPDB1' },
    });

    expect(conflicts.size).toBe(0);
  });

  it('counts names that differ only in case or punctuation as one', () => {
    const conflicts = findIdentifierConflicts({
      rows: TWO_INSTANCES.rows,
      dbIdentifierEdits: { 'conn-b:FREEPDB1': 'freepdb1' },
    });

    expect(conflicts.size).toBe(2);
  });

  it('flags a different database already in the inventory, not the same one again', () => {
    const conflicts = findIdentifierConflicts({
      rows: [PDB_A, MATPDB2],
      existing: [
        { dbIdentifier: 'FREEPDB1', sourceHost: 'host-a', cdbName: 'FREE' },
        { dbIdentifier: 'MATPDB2', sourceHost: 'host-z' },
      ],
    });

    expect([...conflicts]).toEqual([
      [
        'conn-b:MATPDB2',
        { kind: 'existing', other: 'MATPDB2', suggestion: 'FREE2_MATPDB2' },
      ],
    ]);
  });

  it('flags a database on another port of the same host as a different one', () => {
    const row = { ...PDB_A, sourcePort: '1522' };
    const existing = (sourcePort?: number) => [
      {
        dbIdentifier: 'FREEPDB1',
        sourceHost: 'host-a',
        cdbName: 'FREE',
        sourcePort,
      },
    ];

    expect(
      findIdentifierConflicts({ rows: [row], existing: existing(1521) }).get(
        'conn-a:FREEPDB1',
      ),
    ).toEqual({
      kind: 'existing',
      other: 'FREEPDB1',
      suggestion: 'FREE_FREEPDB1',
    });
    expect(
      findIdentifierConflicts({ rows: [row], existing: existing(1522) }).size,
    ).toBe(0);
    // Saved before ports were recorded: taken as the same database.
    expect(
      findIdentifierConflicts({ rows: [row], existing: existing() }).size,
    ).toBe(0);
  });

  it('checks SQL Server rows by their server name', () => {
    const rows = [
      { 'Server Name': 'SQL01', collectorConnectionId: 'a' },
      { 'Server Name': 'SQL01', collectorConnectionId: 'b' },
    ];

    expect(
      findIdentifierConflicts({ rows, idColumn: 'Server Name' }).size,
    ).toBe(2);
  });
});

describe('suggestIdentifier', () => {
  it('prefixes a pluggable database with its CDB', () => {
    expect(suggestIdentifier(PDB_B)).toBe('FREE2_FREEPDB1');
  });

  it('prefixes a non-CDB database with its host', () => {
    expect(
      suggestIdentifier({
        dbIdentifier: 'ORCL',
        cdbName: 'ORCL',
        sourceHost: 'db2.example.com',
      }),
    ).toBe('db2_ORCL');
  });
});

describe('two instances of one host whose CDBs share a name', () => {
  const rows = [
    { ...PDB_A, sourcePort: '1521' },
    {
      ...PDB_A,
      sourcePort: '1522',
      clusterName: 'host-a',
      collectorConnectionId: 'conn-c',
    },
  ];

  it('offers each row a name with its own port', () => {
    const conflicts = findIdentifierConflicts({ rows });

    expect([...conflicts].map(([key, c]) => [key, c.suggestion])).toEqual([
      ['conn-a:FREEPDB1', 'FREE_FREEPDB1_1521'],
      ['conn-c:FREEPDB1', 'FREE_FREEPDB1_1522'],
    ]);
  });

  it('clears once one of them takes its suggestion', () => {
    expect(
      findIdentifierConflicts({
        rows,
        dbIdentifierEdits: { 'conn-c:FREEPDB1': 'FREE_FREEPDB1_1522' },
      }).size,
    ).toBe(0);
  });
});

describe('placeOfRow', () => {
  it('is host:port when the port is known, the host otherwise', () => {
    expect(placeOfRow({ sourceHost: 'host-a', sourcePort: '1522' })).toBe(
      'host-a:1522',
    );
    expect(placeOfRow({ sourceHost: 'host-a' })).toBe('host-a');
  });
});

describe('buildImportCsv with several connections', () => {
  it('applies edits per connection and leaves the connection column out', () => {
    const csv = buildImportCsv({
      csv: TWO_INSTANCES,
      targetRegion: 'us-east-1',
      clusterNameEdits: { 'conn-b:FREEPDB1': 'cluster-b' },
      dbIdentifierEdits: { 'conn-b:FREEPDB1': 'FREE2_FREEPDB1' },
    });

    const parsed = parseCsv(csv);
    expect(parsed.headers).not.toContain('collectorConnectionId');
    expect(
      parsed.rows.map((row) => [row.dbIdentifier, row.clusterName]),
    ).toEqual([
      ['FREEPDB1', 'host-a'],
      ['FREE2_FREEPDB1', 'cluster-b'],
      ['MATPDB2', 'host-b'],
    ]);
  });
});
