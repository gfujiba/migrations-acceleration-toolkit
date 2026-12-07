/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from 'node:fs/promises';
import path from 'node:path';

// ─── Constants ──────────────────────────────────────────────────────────────

const INSTANCE_SUFFIX = '_oracle_instance_level_data.csv';
const DATABASE_SUFFIX = '_oracle_database_level_data.csv';
const FEATURES_SUFFIX = '_oracle_database_features.csv';
const MERGED_FILENAME = 'oracle_collection_merged.csv';

/**
 * Columns to drop from instance_level CSV. "RAC Cluster" duplicated the
 * `Real Application Clusters (RAC)` entry the features CSV reports, which is now
 * the only place the inventory records source RAC usage — the current collector
 * no longer emits it, so it is listed here only to drop it from output produced
 * by an earlier collector release rather than carry it through as an unknown
 * annotation column.
 */
const INSTANCE_DROP_COLUMNS: ReadonlyArray<string> = ['RAC Cluster'];

/**
 * Columns to drop from database_level CSV (duplicates of instance_level).
 * "Trustworthy property" is a SQL Server database property with no Oracle
 * equivalent — the current collector no longer emits it, so it is listed here
 * only to drop it from output produced by an earlier collector release rather
 * than carry it through as an unknown annotation column.
 */
const DATABASE_DROP_COLUMNS: ReadonlyArray<string> = [
  'Server Name',
  'CDB/DB Name',
  'Trustworthy property',
];

/** Columns to drop from features CSV (duplicates of instance_level + database_level) */
const FEATURES_DROP_COLUMNS: ReadonlyArray<string> = [
  'Server Name',
  'CDB/DB Name',
  'Database Name',
];

// ─── Header Rename Maps ──────────────────────────────────────────────────────
// Maps Oracle SQL*Plus output headers → MAT Discovery inventory column names.
// Separate maps per source because some Oracle headers are identical across
// instance-level and database-level CSVs but map to different Discovery fields.

const INSTANCE_HEADER_MAP: ReadonlyMap<string, string> = new Map([
  ['Server Name', 'clusterName'],
  ['CDB/Instance Name', 'cdbName'],
  ['Database Version', 'dbEngineVersion'],
  ['Database Edition', 'dbEngineEdition'],
  ['Nodes', 'nodeCount'],
  ['Total PDB Count', 'pdbCount'],
  ['vCPU Count', 'clusterVcpuCount'],
  ['Total Memory (GB)', 'clusterTotalMemoryGb'],
  ['Free Memory (GB)', 'clusterFreeMemoryGb'],
  ['Total Storage (GB)', 'clusterTotalStorageGb'],
  ['CPU Average 99th Percentile', 'clusterCpuAvgP99'],
  ['CPU Maximum 90th Percentile', 'clusterCpuMaxP90'],
  ['IOPS Average 99th Percentile', 'clusterIopsAvgP99'],
  ['IOPS Maximum 50th Percentile', 'clusterIopsMaxP50'],
  ['Throughput Average 99th Percentile (MB/s)', 'clusterThroughputAvgP99'],
  ['Throughput Maximum 50th Percentile (MB/s)', 'clusterThroughputMaxP50'],
  ['Network Throughput Average (MB/s)', 'clusterNetThroughputAvg'],
  ['Network Throughput Maximum (MB/s)', 'clusterNetThroughputMax'],
]);

const DATABASE_HEADER_MAP: ReadonlyMap<string, string> = new Map([
  ['Database Name', 'dbIdentifier'],
  ['CPU Average 99th Percentile', 'dbCpuAvgP99'],
  ['CPU Maximum 90th Percentile', 'dbCpuMaxP90'],
  ['IOPS Average 99th Percentile', 'dbIopsAvgP99'],
  ['IOPS Maximum 50th Percentile', 'dbIopsMaxP50'],
  ['Throughput Average 99th Percentile (MB/s)', 'dbThroughputAvgP99'],
  ['Throughput Maximum 50th Percentile (MB/s)', 'dbThroughputMaxP50'],
  ['SGA+PGA Total (GB)', 'sgaPgaTotalGb'],
  ['Storage Allocated (GB)', 'storageAllocatedGb'],
  ['Storage Used (GB)', 'storageUsedGb'],
  ['Table Count', 'tableCount'],
  ['Views Count', 'viewCount'],
  ['Index Count', 'indexCount'],
  ['SP Count', 'storedProcCount'],
  ['Function Count', 'functionCount'],
  ['Triggers Count', 'triggerCount'],
  ['Table w/o PK', 'tablesWithoutPk'],
  ['RedoRate Average 99th Percentile (MB/s)', 'dbRedoRateAvgP99'],
  ['RedoRate Maximum 50th Percentile (MB/s)', 'dbRedoRateMaxP50'],
  ['Log Mode', 'logMode'],
  ['Supplemental Log Data Min', 'supplementalLogDataMin'],
  ['Supplemental Log Data PK', 'supplementalLogDataPk'],
  ['Supplemental Log Data UI', 'supplementalLogDataUi'],
  ['Supplemental Log Data All', 'supplementalLogDataAll'],
  ['Table Level Supplemental Log Group Count', 'supplementalLogGroupCount'],
  ['Identifiers Over 30 Bytes', 'identifiersOver30BytesCount'],
  ['LOB Column Count', 'lobColumnCount'],
  ['RMAN Retention Policy', 'rmanRetentionPolicy'],
  ['RMAN Archivelog Deletion Policy', 'rmanArchivelogDeletionPolicy'],
  ['FRA Size (GB)', 'fraSizeGb'],
  ['FRA Used (GB)', 'fraUsedGb'],
  ['Oldest Archived Log SCN', 'oldestArchivedLogScn'],
  ['Oldest Archived Log Age (Days)', 'oldestArchivedLogAgeDays'],
  ['Migration Schemas', 'migrationSchemas'],
  ['Tables w/o PK or UK', 'tablesWithoutKeyCount'],
  ['Tables w/o PK or UK List', 'tablesWithoutKey'],
  ['Tables w/ DMS-Unsupported Types', 'dmsUnsupportedTypeTableCount'],
  ['Tables w/ DMS-Unsupported Types List', 'dmsUnsupportedTypeTables'],
  ['Table w/o PK List', 'tablesWithoutPkTables'],
]);

const FEATURES_HEADER_MAP: ReadonlyMap<string, string> = new Map([
  ['Feature Usage', 'featureUsage'],
  ['DB Link', 'dbLinkCount'],
  ['SA privilege', 'saPrivilegeCount'],
  ['Jobs', 'jobCount'],
  ['BI Components', 'biComponents'],
  ['HA Setup', 'haSetup'],
  ['Ent. Edition feature usage', 'eeFeatureUsage'],
]);

function renameHeaders(
  headers: ReadonlyArray<string>,
  headerMap: ReadonlyMap<string, string>,
): ReadonlyArray<string> {
  return headers.map((h) => headerMap.get(h) ?? h);
}

// ─── CSV Parsing ────────────────────────────────────────────────────────────

/**
 * Parses a single CSV line respecting quoted fields.
 * Handles commas within double-quoted values.
 */
export function parseCsvLine(line: string): ReadonlyArray<string> {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];

    if (inQuotes) {
      if (char === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (char === '"') {
        inQuotes = false;
      } else {
        current += char;
      }
    } else {
      if (char === '"') {
        inQuotes = true;
      } else if (char === ',') {
        fields.push(current.trim());
        current = '';
      } else {
        current += char;
      }
    }
  }

  fields.push(current.trim());
  return fields;
}

/**
 * Parses full CSV content into headers and data rows.
 * Skips empty lines.
 */
export function parseCsv(content: string): {
  readonly headers: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
} {
  const lines = content
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) {
    return { headers: [], rows: [] };
  }

  const headers = parseCsvLine(lines[0]);
  const rows = lines.slice(1).map(parseCsvLine);

  return { headers: [...headers], rows: rows.map((r) => [...r]) };
}

/**
 * Formats a row of fields into a CSV line.
 * Quotes fields that contain commas or double quotes.
 */
export function formatCsvLine(fields: ReadonlyArray<string>): string {
  return fields
    .map((f) => {
      if (f.includes(',') || f.includes('"') || f.includes('\n')) {
        return `"${f.replace(/"/g, '""')}"`;
      }
      return f;
    })
    .join(',');
}

// ─── Column Filtering ───────────────────────────────────────────────────────

/**
 * Returns indices and headers of columns NOT in the drop list.
 */
function filterColumns(
  headers: ReadonlyArray<string>,
  dropColumns: ReadonlyArray<string>,
): {
  readonly indices: ReadonlyArray<number>;
  readonly headers: ReadonlyArray<string>;
} {
  const dropSet = new Set(dropColumns);
  const indices: number[] = [];
  const kept: string[] = [];

  for (let i = 0; i < headers.length; i++) {
    if (!dropSet.has(headers[i])) {
      indices.push(i);
      kept.push(headers[i]);
    }
  }

  return { indices, headers: kept };
}

function pickColumns(
  row: ReadonlyArray<string>,
  indices: ReadonlyArray<number>,
): ReadonlyArray<string> {
  return indices.map((i) => row[i] ?? '');
}

// ─── File Discovery ─────────────────────────────────────────────────────────

interface ICsvFileGroup {
  readonly instanceFile: string;
  readonly databaseFiles: ReadonlyArray<string>;
  readonly featuresFiles: ReadonlyArray<string>;
}

export async function discoverCsvFiles(
  outputDir: string,
): Promise<ICsvFileGroup> {
  const entries = await fs.readdir(outputDir);

  const instanceFiles = entries.filter((f) => f.endsWith(INSTANCE_SUFFIX));
  const databaseFiles = entries.filter((f) => f.endsWith(DATABASE_SUFFIX));
  const featuresFiles = entries.filter((f) => f.endsWith(FEATURES_SUFFIX));

  if (instanceFiles.length === 0) {
    throw new Error(
      `No instance level CSV found in ${outputDir} (expected *${INSTANCE_SUFFIX})`,
    );
  }

  return {
    instanceFile: instanceFiles[0],
    databaseFiles,
    featuresFiles,
  };
}

/**
 * Finds the features file matching a database_level file by filename prefix.
 * e.g. host_db_pdb_oracle_database_level_data.csv → host_db_pdb_oracle_database_features.csv
 */
export function findMatchingFeaturesFile(
  databaseFile: string,
  featuresFiles: ReadonlyArray<string>,
): string | undefined {
  const prefix = databaseFile.replace(DATABASE_SUFFIX, '');
  return featuresFiles.find((f) => f.replace(FEATURES_SUFFIX, '') === prefix);
}

// ─── Merge ──────────────────────────────────────────────────────────────────

/**
 * `sourceHost` is the host the collector connected to, written into every
 * row's `sourceHost` column: the execution tasks count Exports per Source host, and the
 * database-level CSVs do not say which host MAT reaches them on.
 * `sourcePort` is the listener port, written the same way into `sourcePort`:
 * the import tells two same-named databases on one host apart by it.
 */
export async function mergeCsvFiles(
  outputDir: string,
  sourceHost?: string,
  sourcePort?: number,
): Promise<string> {
  const hasPort = sourcePort !== undefined;
  const group = await discoverCsvFiles(outputDir);

  const instanceContent = await fs.readFile(
    path.join(outputDir, group.instanceFile),
    'utf-8',
  );
  const instance = parseCsv(instanceContent);

  if (instance.headers.length === 0 || instance.rows.length === 0) {
    throw new Error('Instance level CSV is empty or has no data rows');
  }

  const dbFilter = filterColumns(instance.headers, INSTANCE_DROP_COLUMNS);
  const mergedLines: string[] = [];
  let mergedHeaderWritten = false;

  for (const dbFile of group.databaseFiles) {
    const dbContent = await fs.readFile(path.join(outputDir, dbFile), 'utf-8');
    const db = parseCsv(dbContent);

    if (db.rows.length === 0) {
      continue;
    }

    const dbKept = filterColumns(db.headers, DATABASE_DROP_COLUMNS);

    const featFile = findMatchingFeaturesFile(dbFile, group.featuresFiles);
    let featKept: {
      readonly indices: ReadonlyArray<number>;
      readonly headers: ReadonlyArray<string>;
    } = { indices: [], headers: [] };
    let featRows: ReadonlyArray<ReadonlyArray<string>> = [];

    if (featFile != null) {
      const featContent = await fs.readFile(
        path.join(outputDir, featFile),
        'utf-8',
      );
      const feat = parseCsv(featContent);
      featKept = filterColumns(feat.headers, FEATURES_DROP_COLUMNS);
      featRows = feat.rows;
    }

    // "Database Name" (CON_NAME) also seeds sourceServiceName, the service the
    // generated DMS Source endpoint connects to. It is a separate column so a
    // rename of dbIdentifier in Review Inventory does not change it.
    const dbNameIdx = db.headers.indexOf('Database Name');

    // Write merged header once (rename Oracle headers → Discovery column names)
    if (!mergedHeaderWritten) {
      const mergedHeaders = [
        ...renameHeaders(dbFilter.headers, INSTANCE_HEADER_MAP),
        ...renameHeaders(dbKept.headers, DATABASE_HEADER_MAP),
        ...renameHeaders(featKept.headers, FEATURES_HEADER_MAP),
        ...(dbNameIdx >= 0 ? ['sourceServiceName'] : []),
        ...(sourceHost ? ['sourceHost'] : []),
        ...(hasPort ? ['sourcePort'] : []),
      ];
      mergedLines.push(formatCsvLine(mergedHeaders));
      mergedHeaderWritten = true;
    }

    // Match instance row by Server Name
    const serverNameIdx = instance.headers.indexOf('Server Name');
    const dbServerNameIdx = db.headers.indexOf('Server Name');

    for (let i = 0; i < db.rows.length; i++) {
      const dbRow = db.rows[i];
      const dbServerName = dbServerNameIdx >= 0 ? dbRow[dbServerNameIdx] : '';

      // Find matching instance row
      const instanceRow =
        serverNameIdx >= 0
          ? instance.rows.find((r) => r[serverNameIdx] === dbServerName)
          : instance.rows[0];

      const instFields = pickColumns(
        instanceRow ?? instance.rows[0],
        dbFilter.indices,
      );
      const dbFields = pickColumns(dbRow, dbKept.indices);

      // Match features row (1:1 with database row, same index)
      const featRow = i < featRows.length ? featRows[i] : [];
      const featFields = pickColumns(featRow, featKept.indices);

      mergedLines.push(
        formatCsvLine([
          ...instFields,
          ...dbFields,
          ...featFields,
          ...(dbNameIdx >= 0 ? [dbRow[dbNameIdx] ?? ''] : []),
          ...(sourceHost ? [sourceHost] : []),
          ...(hasPort ? [String(sourcePort)] : []),
        ]),
      );
    }
  }

  if (!mergedHeaderWritten) {
    throw new Error('No database level CSV files with data found for merging');
  }

  const outputPath = path.join(outputDir, MERGED_FILENAME);
  await fs.writeFile(outputPath, mergedLines.join('\n') + '\n');
  return outputPath;
}
