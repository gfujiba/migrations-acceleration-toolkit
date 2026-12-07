/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  parseCsvLine,
  parseCsv,
  formatCsvLine,
  discoverCsvFiles,
  findMatchingFeaturesFile,
  mergeCsvFiles,
} from './csv-merger.js';

// ─── CSV Fixtures ───────────────────────────────────────────────────────────

const INSTANCE_HEADERS =
  'Server Name,CDB/Instance Name,Database Version,Database Edition,Nodes,' +
  'Total PDB Count,vCPU Count,Total Memory (GB),Free Memory (GB),Total Storage (GB),' +
  'CPU Average 99th Percentile,CPU Maximum 90th Percentile,' +
  'IOPS Average 99th Percentile,IOPS Maximum 50th Percentile,' +
  'Throughput Average 99th Percentile (MB/s),Throughput Maximum 50th Percentile (MB/s),' +
  'Network Throughput Average (MB/s),Network Throughput Maximum (MB/s)';

const INSTANCE_ROW =
  'dbhost01,ORCL,19.3.0.0.0,Enterprise Edition,1,2,4,32,16,500,' +
  '0.15,0.30,120,80,4.5,3.2,0.5,0.3';

const DB_HEADERS =
  'Server Name,CDB/DB Name,Database Name,' +
  'CPU Average 99th Percentile,CPU Maximum 90th Percentile,' +
  'IOPS Average 99th Percentile,IOPS Maximum 50th Percentile,' +
  'Throughput Average 99th Percentile (MB/s),Throughput Maximum 50th Percentile (MB/s),' +
  'SGA+PGA Total (GB),Storage Allocated (GB),Storage Used (GB),' +
  'Table Count,Views Count,Index Count,SP Count,Function Count,Triggers Count,' +
  'Table w/o PK,' +
  'RedoRate Average 99th Percentile (MB/s),RedoRate Maximum 50th Percentile (MB/s),' +
  'Log Mode,Supplemental Log Data Min,Supplemental Log Data PK,Supplemental Log Data UI,Supplemental Log Data All,' +
  'Table Level Supplemental Log Group Count,Identifiers Over 30 Bytes,LOB Column Count,' +
  'RMAN Retention Policy,RMAN Archivelog Deletion Policy,FRA Size (GB),FRA Used (GB),' +
  'Oldest Archived Log SCN,Oldest Archived Log Age (Days)';

function makeDbRow(pdbName: string): string {
  return (
    `dbhost01,ORCL,${pdbName},` +
    '0.05,0.10,50,30,1.2,0.8,' +
    '2.5,45.0,30.0,' +
    '150,40,200,80,20,10,' +
    '12,' +
    '0.4,0.01,' +
    'ARCHIVELOG,YES,YES,NO,NO,' +
    '3,0,5,' +
    '7,BACKED UP 1 TIMES,100.0,42.5,' +
    '123456,2.3'
  );
}

const FEAT_HEADERS =
  'Server Name,CDB/DB Name,Database Name,' +
  'Feature Usage,DB Link,SA privilege,Jobs,BI Components,HA Setup,Ent. Edition feature usage';

function makeFeatRow(pdbName: string): string {
  return `dbhost01,ORCL,${pdbName},"Oracle Multitenant, Partitioning",2,0,14,None,None,Parallel SQL Query Execution`;
}

// ─── Temp Directory Helper ──────────────────────────────────────────────────

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'csv-merger-test-'));
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

async function writeFixture(filename: string, content: string): Promise<void> {
  await fs.writeFile(path.join(tmpDir, filename), content);
}

// ─── parseCsvLine ───────────────────────────────────────────────────────────

describe('parseCsvLine', () => {
  it('splits simple comma-separated fields', () => {
    expect(parseCsvLine('a,b,c')).toEqual(['a', 'b', 'c']);
  });

  it('handles quoted fields with commas', () => {
    expect(parseCsvLine('a,"b,c",d')).toEqual(['a', 'b,c', 'd']);
  });

  it('handles escaped double quotes', () => {
    expect(parseCsvLine('a,"b""c",d')).toEqual(['a', 'b"c', 'd']);
  });

  it('handles empty fields', () => {
    expect(parseCsvLine('a,,c')).toEqual(['a', '', 'c']);
  });

  it('trims whitespace around fields', () => {
    expect(parseCsvLine(' a , b , c ')).toEqual(['a', 'b', 'c']);
  });

  it('handles single field', () => {
    expect(parseCsvLine('only')).toEqual(['only']);
  });
});

// ─── parseCsv ───────────────────────────────────────────────────────────────

describe('parseCsv', () => {
  it('parses headers and rows', () => {
    const content = 'h1,h2,h3\nv1,v2,v3\nv4,v5,v6';
    const result = parseCsv(content);
    expect(result.headers).toEqual(['h1', 'h2', 'h3']);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]).toEqual(['v1', 'v2', 'v3']);
  });

  it('skips empty lines', () => {
    const content = 'h1,h2\n\nv1,v2\n\n';
    const result = parseCsv(content);
    expect(result.rows).toHaveLength(1);
  });

  it('returns empty headers and rows for empty content', () => {
    const result = parseCsv('');
    expect(result.headers).toEqual([]);
    expect(result.rows).toEqual([]);
  });
});

// ─── formatCsvLine ──────────────────────────────────────────────────────────

describe('formatCsvLine', () => {
  it('joins simple fields with commas', () => {
    expect(formatCsvLine(['a', 'b', 'c'])).toBe('a,b,c');
  });

  it('quotes fields containing commas', () => {
    expect(formatCsvLine(['a', 'b,c', 'd'])).toBe('a,"b,c",d');
  });

  it('escapes double quotes within quoted fields', () => {
    expect(formatCsvLine(['a', 'b"c', 'd'])).toBe('a,"b""c",d');
  });

  it('round-trips with parseCsvLine', () => {
    const original = ['hello', 'world, test', 'foo"bar'];
    const line = formatCsvLine(original);
    expect(parseCsvLine(line)).toEqual(original);
  });
});

// ─── discoverCsvFiles ───────────────────────────────────────────────────────

describe('discoverCsvFiles', () => {
  it('discovers files by suffix pattern', async () => {
    await writeFixture('dbhost01_orcl_oracle_instance_level_data.csv', 'h\n');
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_level_data.csv',
      'h\n',
    );
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_features.csv',
      'h\n',
    );

    const group = await discoverCsvFiles(tmpDir);
    expect(group.instanceFile).toBe(
      'dbhost01_orcl_oracle_instance_level_data.csv',
    );
    expect(group.databaseFiles).toHaveLength(1);
    expect(group.featuresFiles).toHaveLength(1);
  });

  it('throws when no instance file found', async () => {
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_level_data.csv',
      'h\n',
    );
    await expect(discoverCsvFiles(tmpDir)).rejects.toThrow(
      'No instance level CSV found',
    );
  });
});

// ─── findMatchingFeaturesFile ───────────────────────────────────────────────

describe('findMatchingFeaturesFile', () => {
  it('matches by shared filename prefix', () => {
    const result = findMatchingFeaturesFile(
      'host_db_pdb1_oracle_database_level_data.csv',
      [
        'host_db_pdb1_oracle_database_features.csv',
        'host_db_pdb2_oracle_database_features.csv',
      ],
    );
    expect(result).toBe('host_db_pdb1_oracle_database_features.csv');
  });

  it('returns undefined when no match', () => {
    const result = findMatchingFeaturesFile(
      'host_db_pdb3_oracle_database_level_data.csv',
      ['host_db_pdb1_oracle_database_features.csv'],
    );
    expect(result).toBeUndefined();
  });
});

// ─── mergeCsvFiles ──────────────────────────────────────────────────────────

describe('mergeCsvFiles', () => {
  it('writes the host the collector connected to into every row as sourceHost', async () => {
    await writeFixture(
      'dbhost01_orcl_oracle_instance_level_data.csv',
      `${INSTANCE_HEADERS}\n${INSTANCE_ROW}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_level_data.csv',
      `${DB_HEADERS}\n${makeDbRow('PDB1')}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb2_oracle_database_level_data.csv',
      `${DB_HEADERS}\n${makeDbRow('PDB2')}\n`,
    );

    const merged = parseCsv(
      await fs.readFile(await mergeCsvFiles(tmpDir, '10.0.1.5'), 'utf-8'),
    );

    const column = merged.headers.indexOf('sourceHost');
    expect(column).toBe(merged.headers.length - 1);
    expect(merged.rows.map((row) => row[column])).toEqual([
      '10.0.1.5',
      '10.0.1.5',
    ]);
  });

  it('writes the port the collector connected to into every row as sourcePort', async () => {
    await writeFixture(
      'dbhost01_orcl_oracle_instance_level_data.csv',
      `${INSTANCE_HEADERS}\n${INSTANCE_ROW}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_level_data.csv',
      `${DB_HEADERS}\n${makeDbRow('PDB1')}\n`,
    );

    const merged = parseCsv(
      await fs.readFile(await mergeCsvFiles(tmpDir, '10.0.1.5', 1522), 'utf-8'),
    );

    expect(merged.headers.slice(-2)).toEqual(['sourceHost', 'sourcePort']);
    expect(merged.rows.map((row) => row.slice(-2))).toEqual([
      ['10.0.1.5', '1522'],
    ]);
  });

  it('adds no sourceHost column when no host is given', async () => {
    await writeFixture(
      'dbhost01_orcl_oracle_instance_level_data.csv',
      `${INSTANCE_HEADERS}\n${INSTANCE_ROW}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_level_data.csv',
      `${DB_HEADERS}\n${makeDbRow('PDB1')}\n`,
    );

    const merged = parseCsv(
      await fs.readFile(await mergeCsvFiles(tmpDir), 'utf-8'),
    );

    expect(merged.headers).not.toContain('sourceHost');
  });

  it('merges CDB with 2 PDBs correctly', async () => {
    await writeFixture(
      'dbhost01_orcl_oracle_instance_level_data.csv',
      `${INSTANCE_HEADERS}\n${INSTANCE_ROW}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_level_data.csv',
      `${DB_HEADERS}\n${makeDbRow('PDB1')}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb2_oracle_database_level_data.csv',
      `${DB_HEADERS}\n${makeDbRow('PDB2')}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_features.csv',
      `${FEAT_HEADERS}\n${makeFeatRow('PDB1')}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb2_oracle_database_features.csv',
      `${FEAT_HEADERS}\n${makeFeatRow('PDB2')}\n`,
    );

    const outputPath = await mergeCsvFiles(tmpDir);
    expect(outputPath).toContain('oracle_collection_merged.csv');

    const content = await fs.readFile(outputPath, 'utf-8');
    const merged = parseCsv(content);

    // 2 data rows (one per PDB)
    expect(merged.rows).toHaveLength(2);

    // Headers: 18 instance + (35-2) database + (10-3) features
    // + sourceServiceName = 59
    expect(merged.headers).toHaveLength(59);

    // No duplicate clusterName (renamed from Server Name) or CDB/DB Name
    const serverNameCount = merged.headers.filter(
      (h) => h === 'clusterName',
    ).length;
    expect(serverNameCount).toBe(1);
    const cdbNameCount = merged.headers.filter(
      (h) => h === 'CDB/DB Name',
    ).length;
    expect(cdbNameCount).toBe(0); // dropped from both database and features

    // dbIdentifier present once (renamed from Database Name in database_level,
    // dropped from features)
    const dbNameCount = merged.headers.filter(
      (h) => h === 'dbIdentifier',
    ).length;
    expect(dbNameCount).toBe(1);

    // Check PDB names are in the rows
    const dbNameIdx = merged.headers.indexOf('dbIdentifier');
    expect(merged.rows[0][dbNameIdx]).toBe('PDB1');
    expect(merged.rows[1][dbNameIdx]).toBe('PDB2');

    // sourceServiceName is seeded from the same Database Name
    const serviceIdx = merged.headers.indexOf('sourceServiceName');
    expect(merged.rows[0][serviceIdx]).toBe('PDB1');
    expect(merged.rows[1][serviceIdx]).toBe('PDB2');

    // Feature Usage (renamed to featureUsage) should be present and unquoted
    const featIdx = merged.headers.indexOf('featureUsage');
    expect(featIdx).toBeGreaterThan(-1);
    expect(merged.rows[0][featIdx]).toBe('Oracle Multitenant, Partitioning');
  });

  it('merges non-CDB (single database) correctly', async () => {
    const nonCdbInstanceRow =
      'dbhost01,XE,11.2.0.4.0,Express Edition,N,1,0,2,4,2,50,' +
      '0.05,0.10,10,5,0.5,0.3,0.1,0.05';

    await writeFixture(
      'dbhost01_xe_oracle_instance_level_data.csv',
      `${INSTANCE_HEADERS}\n${nonCdbInstanceRow}\n`,
    );
    await writeFixture(
      'dbhost01_xe_cdb_oracle_database_level_data.csv',
      `${DB_HEADERS}\n${makeDbRow('XE').replace('ORCL', 'XE')}\n`,
    );
    await writeFixture(
      'dbhost01_xe_cdb_oracle_database_features.csv',
      `${FEAT_HEADERS}\n${makeFeatRow('XE').replace('ORCL', 'XE')}\n`,
    );

    const outputPath = await mergeCsvFiles(tmpDir);
    const content = await fs.readFile(outputPath, 'utf-8');
    const merged = parseCsv(content);

    expect(merged.rows).toHaveLength(1);
    expect(merged.headers).toHaveLength(59);
  });

  it('maps the tables-without-key columns onto the inventory fields', async () => {
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_instance_level_data.csv',
      `${INSTANCE_HEADERS}\n${INSTANCE_ROW}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_level_data.csv',
      `${DB_HEADERS},Tables w/o PK or UK,Tables w/o PK or UK List\n` +
        `${makeDbRow('PDB1')},2,"APP.T_LOG, APP.T_TMP"\n`,
    );

    const outputPath = await mergeCsvFiles(tmpDir);
    const merged = parseCsv(await fs.readFile(outputPath, 'utf-8'));

    const countIdx = merged.headers.indexOf('tablesWithoutKeyCount');
    const listIdx = merged.headers.indexOf('tablesWithoutKey');
    expect(countIdx).toBeGreaterThan(-1);
    expect(listIdx).toBeGreaterThan(-1);
    expect(merged.rows[0][countIdx]).toBe('2');
    expect(merged.rows[0][listIdx]).toBe('APP.T_LOG, APP.T_TMP');
  });

  it('maps the DMS-unsupported-type columns onto the inventory fields', async () => {
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_instance_level_data.csv',
      `${INSTANCE_HEADERS}\n${INSTANCE_ROW}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_level_data.csv',
      `${DB_HEADERS},Tables w/o PK or UK,Tables w/o PK or UK List,` +
        'Tables w/ DMS-Unsupported Types,Tables w/ DMS-Unsupported Types List\n' +
        `${makeDbRow('PDB1')},0,"",2,"APP.DOCS, APP.GEO"\n`,
    );

    const outputPath = await mergeCsvFiles(tmpDir);
    const merged = parseCsv(await fs.readFile(outputPath, 'utf-8'));

    const countIdx = merged.headers.indexOf('dmsUnsupportedTypeTableCount');
    const listIdx = merged.headers.indexOf('dmsUnsupportedTypeTables');
    expect(countIdx).toBeGreaterThan(-1);
    expect(listIdx).toBeGreaterThan(-1);
    expect(merged.rows[0][countIdx]).toBe('2');
    expect(merged.rows[0][listIdx]).toBe('APP.DOCS, APP.GEO');
  });

  it('drops the Trustworthy property column an older collector emitted', async () => {
    // "Trustworthy property" is a SQL Server property the Oracle collector used
    // to pad with a placeholder. Output from such a release must not surface it
    // as an unknown annotation column.
    const insertAfterTriggers = (csvLine: string, value: string): string => {
      const cells = csvLine.split(',');
      cells.splice(cells.indexOf('Triggers Count') + 1, 0, value);
      return cells.join(',');
    };
    const legacyHeaders = insertAfterTriggers(
      DB_HEADERS,
      'Trustworthy property',
    );
    const triggersIdx = DB_HEADERS.split(',').indexOf('Triggers Count');
    const legacyRowCells = makeDbRow('PDB1').split(',');
    legacyRowCells.splice(triggersIdx + 1, 0, 'N/A');

    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_instance_level_data.csv',
      `${INSTANCE_HEADERS}\n${INSTANCE_ROW}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_level_data.csv',
      `${legacyHeaders}\n${legacyRowCells.join(',')}\n`,
    );

    const outputPath = await mergeCsvFiles(tmpDir);
    const merged = parseCsv(await fs.readFile(outputPath, 'utf-8'));

    expect(merged.headers).not.toContain('Trustworthy property');
    expect(merged.headers).not.toContain('trustworthyProperty');
    // The surrounding columns still line up with their values
    const triggerIdx = merged.headers.indexOf('triggerCount');
    const noPkIdx = merged.headers.indexOf('tablesWithoutPk');
    expect(merged.rows[0][triggerIdx]).toBe('10');
    expect(merged.rows[0][noPkIdx]).toBe('12');
  });

  it('drops the RAC Cluster column an older collector emitted', async () => {
    // "RAC Cluster" duplicated the features CSV's "Real Application Clusters
    // (RAC)" entry, which is now the only place the inventory reads source RAC
    // usage from. Output from a release that still emits it must not surface it
    // as an unknown annotation column, and the columns after it must stay
    // aligned with their values.
    const legacyHeaderCells = INSTANCE_HEADERS.split(',');
    const legacyRowCells = INSTANCE_ROW.split(',');
    const nodesIdx = legacyHeaderCells.indexOf('Nodes');
    legacyHeaderCells.splice(nodesIdx, 0, 'RAC Cluster');
    legacyRowCells.splice(nodesIdx, 0, 'Y');

    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_instance_level_data.csv',
      `${legacyHeaderCells.join(',')}\n${legacyRowCells.join(',')}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_level_data.csv',
      `${DB_HEADERS}\n${makeDbRow('PDB1')}\n`,
    );

    const outputPath = await mergeCsvFiles(tmpDir);
    const merged = parseCsv(await fs.readFile(outputPath, 'utf-8'));

    expect(merged.headers).not.toContain('RAC Cluster');
    expect(merged.headers).not.toContain('isRacCluster');
    const nodeIdx = merged.headers.indexOf('nodeCount');
    const pdbIdx = merged.headers.indexOf('pdbCount');
    expect(merged.rows[0][nodeIdx]).toBe('1');
    expect(merged.rows[0][pdbIdx]).toBe('2');
  });

  it('maps the Table w/o PK List column onto the inventory field', async () => {
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_instance_level_data.csv',
      `${INSTANCE_HEADERS}\n${INSTANCE_ROW}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_level_data.csv',
      `${DB_HEADERS},Table w/o PK List\n` +
        `${makeDbRow('PDB1')},"CO.WL_LOG, HR.WL_LOG"\n`,
    );

    const outputPath = await mergeCsvFiles(tmpDir);
    const merged = parseCsv(await fs.readFile(outputPath, 'utf-8'));

    const listIdx = merged.headers.indexOf('tablesWithoutPkTables');
    expect(listIdx).toBeGreaterThan(-1);
    expect(merged.rows[0][listIdx]).toBe('CO.WL_LOG, HR.WL_LOG');
  });

  it('handles missing features file gracefully', async () => {
    await writeFixture(
      'dbhost01_orcl_oracle_instance_level_data.csv',
      `${INSTANCE_HEADERS}\n${INSTANCE_ROW}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_level_data.csv',
      `${DB_HEADERS}\n${makeDbRow('PDB1')}\n`,
    );
    // No features file

    const outputPath = await mergeCsvFiles(tmpDir);
    const content = await fs.readFile(outputPath, 'utf-8');
    const merged = parseCsv(content);

    expect(merged.rows).toHaveLength(1);
    // 18 instance + 33 database (no features columns) + sourceServiceName
    expect(merged.headers).toHaveLength(52);
  });

  it('skips database files with no data rows', async () => {
    await writeFixture(
      'dbhost01_orcl_oracle_instance_level_data.csv',
      `${INSTANCE_HEADERS}\n${INSTANCE_ROW}\n`,
    );
    // database file with header only (no data)
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_level_data.csv',
      `${DB_HEADERS}\n`,
    );
    // Another database file with data
    await writeFixture(
      'dbhost01_orcl_pdb2_oracle_database_level_data.csv',
      `${DB_HEADERS}\n${makeDbRow('PDB2')}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb2_oracle_database_features.csv',
      `${FEAT_HEADERS}\n${makeFeatRow('PDB2')}\n`,
    );

    const outputPath = await mergeCsvFiles(tmpDir);
    const content = await fs.readFile(outputPath, 'utf-8');
    const merged = parseCsv(content);

    // Only PDB2 row (PDB1 had no data)
    expect(merged.rows).toHaveLength(1);
    const dbNameIdx = merged.headers.indexOf('dbIdentifier');
    expect(merged.rows[0][dbNameIdx]).toBe('PDB2');
  });

  it('throws when instance CSV has no data rows', async () => {
    await writeFixture(
      'dbhost01_orcl_oracle_instance_level_data.csv',
      `${INSTANCE_HEADERS}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_level_data.csv',
      `${DB_HEADERS}\n${makeDbRow('PDB1')}\n`,
    );

    await expect(mergeCsvFiles(tmpDir)).rejects.toThrow(
      'Instance level CSV is empty or has no data rows',
    );
  });

  it('throws when no database files have data', async () => {
    await writeFixture(
      'dbhost01_orcl_oracle_instance_level_data.csv',
      `${INSTANCE_HEADERS}\n${INSTANCE_ROW}\n`,
    );
    // No database files at all

    await expect(mergeCsvFiles(tmpDir)).rejects.toThrow(
      'No database level CSV files with data found',
    );
  });

  it('preserves instance data for each PDB row', async () => {
    await writeFixture(
      'dbhost01_orcl_oracle_instance_level_data.csv',
      `${INSTANCE_HEADERS}\n${INSTANCE_ROW}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_level_data.csv',
      `${DB_HEADERS}\n${makeDbRow('PDB1')}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb2_oracle_database_level_data.csv',
      `${DB_HEADERS}\n${makeDbRow('PDB2')}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_features.csv',
      `${FEAT_HEADERS}\n${makeFeatRow('PDB1')}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb2_oracle_database_features.csv',
      `${FEAT_HEADERS}\n${makeFeatRow('PDB2')}\n`,
    );

    const outputPath = await mergeCsvFiles(tmpDir);
    const content = await fs.readFile(outputPath, 'utf-8');
    const merged = parseCsv(content);

    // Both rows should have same instance-level data
    // (Database Version → dbEngineVersion, Server Name → clusterName)
    const versionIdx = merged.headers.indexOf('dbEngineVersion');
    expect(merged.rows[0][versionIdx]).toBe('19.3.0.0.0');
    expect(merged.rows[1][versionIdx]).toBe('19.3.0.0.0');

    const serverIdx = merged.headers.indexOf('clusterName');
    expect(merged.rows[0][serverIdx]).toBe('dbhost01');
    expect(merged.rows[1][serverIdx]).toBe('dbhost01');
  });

  it('merges DMS pre-flight and archive log retention columns', async () => {
    await writeFixture(
      'dbhost01_orcl_oracle_instance_level_data.csv',
      `${INSTANCE_HEADERS}\n${INSTANCE_ROW}\n`,
    );
    await writeFixture(
      'dbhost01_orcl_pdb1_oracle_database_level_data.csv',
      `${DB_HEADERS}\n${makeDbRow('PDB1')}\n`,
    );

    const outputPath = await mergeCsvFiles(tmpDir);
    const content = await fs.readFile(outputPath, 'utf-8');
    const merged = parseCsv(content);

    const expectDbField = (renamedHeader: string, expected: string): void => {
      const idx = merged.headers.indexOf(renamedHeader);
      expect(idx).toBeGreaterThan(-1);
      expect(merged.rows[0][idx]).toBe(expected);
    };

    expectDbField('logMode', 'ARCHIVELOG');
    expectDbField('supplementalLogDataMin', 'YES');
    expectDbField('supplementalLogDataPk', 'YES');
    expectDbField('supplementalLogDataUi', 'NO');
    expectDbField('supplementalLogDataAll', 'NO');
    expectDbField('supplementalLogGroupCount', '3');
    expectDbField('identifiersOver30BytesCount', '0');
    expectDbField('lobColumnCount', '5');
    expectDbField('rmanRetentionPolicy', '7');
    expectDbField('rmanArchivelogDeletionPolicy', 'BACKED UP 1 TIMES');
    expectDbField('fraSizeGb', '100.0');
    expectDbField('fraUsedGb', '42.5');
    expectDbField('oldestArchivedLogScn', '123456');
    expectDbField('oldestArchivedLogAgeDays', '2.3');
  });
});
