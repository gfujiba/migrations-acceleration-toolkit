/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * CSV helpers shared by the Oracle and SQL Server data collectors. Both
 * collectors download a `collection.csv` from the engine, let the user review
 * it, and then upload it back as a new Discovery inventory revision.
 */

export interface CsvRow {
  [key: string]: string;
}

export interface CollectionCsv {
  headers: string[];
  rows: CsvRow[];
}

export interface RegionOption {
  value: string;
  label: string;
}

// ─── AWS Regions ──────────────────────────────────────────────────────────────

export const AWS_REGIONS: RegionOption[] = [
  { value: 'us-east-1', label: 'US East (N. Virginia)' },
  { value: 'us-east-2', label: 'US East (Ohio)' },
  { value: 'us-west-1', label: 'US West (N. California)' },
  { value: 'us-west-2', label: 'US West (Oregon)' },
  { value: 'ap-southeast-1', label: 'Asia Pacific (Singapore)' },
  { value: 'ap-southeast-2', label: 'Asia Pacific (Sydney)' },
  { value: 'ap-northeast-1', label: 'Asia Pacific (Tokyo)' },
  { value: 'ap-northeast-2', label: 'Asia Pacific (Seoul)' },
  { value: 'ap-south-1', label: 'Asia Pacific (Mumbai)' },
  { value: 'eu-west-1', label: 'Europe (Ireland)' },
  { value: 'eu-west-2', label: 'Europe (London)' },
  { value: 'eu-central-1', label: 'Europe (Frankfurt)' },
  { value: 'ca-central-1', label: 'Canada (Central)' },
  { value: 'sa-east-1', label: 'South America (Sao Paulo)' },
];

// ─── Parse / serialize ────────────────────────────────────────────────────────

/**
 * Splits one CSV line into fields, keeping commas inside double-quoted fields
 * and unescaping `""`. List columns such as `Migration Schemas` and
 * `Feature Usage` arrive quoted (`"CO, HR, SH"`); a plain `split(',')` breaks
 * them apart and shifts every later column.
 */
function parseCsvLine(line: string): string[] {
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
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      fields.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }

  fields.push(current.trim());
  return fields;
}

export function parseCsv(csvContent: string): CollectionCsv {
  const lines = csvContent.trim().split('\n');
  if (lines.length === 0) return { headers: [], rows: [] };

  const headers = parseCsvLine(lines[0]);
  const rows = lines.slice(1).map((line) => {
    const values = parseCsvLine(line);
    const row: CsvRow = {};
    headers.forEach((header, idx) => {
      row[header] = values[idx] || '';
    });
    return row;
  });

  return { headers, rows };
}

export function serializeCsv(headers: string[], rows: CsvRow[]): string {
  const headerLine = headers.map((h) => `"${h}"`).join(',');
  const dataLines = rows.map((row) =>
    headers.map((h) => `"${(row[h] || '').replace(/"/g, '""')}"`).join(','),
  );
  return [headerLine, ...dataLines].join('\n');
}

// ─── Rows of several connections ──────────────────────────────────────────────

/**
 * The column the engine adds to say which connection a row was collected
 * from. It keeps the review step's edits apart for two instances' databases
 * of the same name, and is left out of the import.
 */
export const COLLECTOR_CONNECTION_ID_COLUMN = 'collectorConnectionId';

/** The column an Oracle collection names each database by. */
export const ORACLE_ID_COLUMN = 'dbIdentifier';

/**
 * The key the review step files a row's edits under: its identifier, prefixed
 * with the connection it came from when the collection says so.
 */
export function rowKeyOf(row: CsvRow, idColumn = ORACLE_ID_COLUMN): string {
  const connectionId = row[COLLECTOR_CONNECTION_ID_COLUMN];
  return connectionId ? `${connectionId}:${row[idColumn]}` : row[idColumn];
}

/**
 * The AWS resource name an identifier gives, which is what two databases must
 * not share. Mirrors the engine's `dbIdentifierKey`: lower case, with every
 * run of characters other than a letter, digit or hyphen turned into one
 * hyphen.
 */
export function identifierKey(dbIdentifier: string): string {
  const key = dbIdentifier
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return key || dbIdentifier;
}

/** A database already in the inventory, as far as a name clash is concerned. */
export interface ExistingDatabase {
  dbIdentifier: string;
  sourceHost?: string;
  sourcePort?: number;
  cdbName?: string;
}

/**
 * Why a row cannot be imported under its identifier, with the rename to
 * offer for it.
 */
export type IdentifierConflict =
  /** Another row of this collection has the same resource name. */
  | { kind: 'duplicate'; other: string; suggestion: string }
  /** A different database already in the inventory has it. */
  | { kind: 'existing'; other: string; suggestion: string };

function differs(a: string | undefined, b: string | undefined): boolean {
  if (!a?.trim() || !b?.trim()) return false;
  return a.trim().toLowerCase() !== b.trim().toLowerCase();
}

/** Ports differ only when both are known; one imported before ports were
 * recorded matches any. */
function portDiffers(
  a: string | number | undefined,
  b: string | number | undefined,
): boolean {
  const x = a === undefined ? '' : String(a).trim();
  const y = b === undefined ? '' : String(b).trim();
  return x !== '' && y !== '' && x !== y;
}

/**
 * The rows, by `rowKeyOf`, whose identifier (after `dbIdentifierEdits`) the
 * import would refuse: one another row of the collection also gives, or one a
 * different database already in the inventory has. The same database on the
 * same host, port and CDB is not a clash; the import updates it.
 */
export function findIdentifierConflicts({
  rows,
  dbIdentifierEdits = {},
  existing = [],
  idColumn = ORACLE_ID_COLUMN,
}: {
  rows: CsvRow[];
  dbIdentifierEdits?: Record<string, string>;
  existing?: ExistingDatabase[];
  idColumn?: string;
}): Map<string, IdentifierConflict> {
  const conflicts = new Map<string, IdentifierConflict>();
  const identifierOf = (row: CsvRow) =>
    dbIdentifierEdits[rowKeyOf(row, idColumn)] ?? row[idColumn] ?? '';

  const byKey = new Map<string, CsvRow[]>();
  for (const row of rows) {
    const key = identifierKey(identifierOf(row));
    byKey.set(key, [...(byKey.get(key) ?? []), row]);
  }
  for (const group of byKey.values()) {
    if (group.length < 2) continue;
    for (const row of group) {
      const other = group.find((r) => r !== row)!;
      conflicts.set(rowKeyOf(row, idColumn), {
        kind: 'duplicate',
        other: identifierOf(other),
        suggestion: suggestIdentifier(row, other),
      });
    }
  }

  const existingByKey = new Map(
    existing.map((db) => [identifierKey(db.dbIdentifier), db]),
  );
  for (const row of rows) {
    const rowKey = rowKeyOf(row, idColumn);
    if (conflicts.has(rowKey)) continue;
    const identifier = identifierOf(row);
    const db = existingByKey.get(identifierKey(identifier));
    if (!db) continue;
    if (
      db.dbIdentifier !== identifier ||
      differs(db.sourceHost, row.sourceHost) ||
      portDiffers(db.sourcePort, row.sourcePort) ||
      differs(db.cdbName, row.cdbName)
    ) {
      conflicts.set(rowKey, {
        kind: 'existing',
        other: db.dbIdentifier,
        suggestion: suggestIdentifier(row),
      });
    }
  }
  return conflicts;
}

function baseSuggestion(row: CsvRow): string {
  const name = row[ORACLE_ID_COLUMN] ?? '';
  const cdb = row.cdbName?.trim();
  if (cdb && cdb.toLowerCase() !== name.toLowerCase()) return `${cdb}_${name}`;
  const host = (row.sourceHost || row.clusterName || '').split('.')[0].trim();
  return host ? `${host}_${name}` : name;
}

/**
 * A rename to offer for a row whose identifier clashes: `<CDB>_<PDB>` for a
 * pluggable database, `<host>_<name>` otherwise, using the first label of the
 * host name. When `other`, the row it clashes with in the same collection,
 * would be offered the same name (two instances of one host whose CDBs share
 * a name), the row's port is added: `<CDB>_<PDB>_<port>`.
 */
export function suggestIdentifier(row: CsvRow, other?: CsvRow): string {
  const base = baseSuggestion(row);
  if (
    other &&
    identifierKey(baseSuggestion(other)) === identifierKey(base) &&
    portDiffers(row.sourcePort, other.sourcePort)
  ) {
    return `${base}_${String(row.sourcePort).trim()}`;
  }
  return base;
}

/** Where a row was collected from: `host:port`, or the host alone. */
export function placeOfRow(row: CsvRow): string {
  const host = row.sourceHost?.trim() ?? '';
  const port = row.sourcePort?.trim() ?? '';
  return host && port ? `${host}:${port}` : host;
}

// ─── Import payload ───────────────────────────────────────────────────────────

export interface BuildImportCsvOptions {
  /** The collected data as downloaded from the engine. */
  csv: CollectionCsv;
  /** Region chosen in the review step, written to every row. */
  targetRegion: string;
  /**
   * Cluster-name overrides keyed by `rowKeyOf`. Omit for collectors whose
   * review step does not expose cluster-name editing.
   */
  clusterNameEdits?: Record<string, string>;
  /** Database Identifier renames keyed by `rowKeyOf`. */
  dbIdentifierEdits?: Record<string, string>;
}

/**
 * Applies the review step's edits to the collected CSV and serializes it for
 * upload. `targetAWSRegion` is added by the UI, so its header is appended when
 * the collection itself did not produce one. The connection column is the
 * engine's bookkeeping, not a property of the database, so it is left out.
 */
export function buildImportCsv({
  csv,
  targetRegion,
  clusterNameEdits,
  dbIdentifierEdits,
}: BuildImportCsvOptions): string {
  const rows = csv.rows.map((row) => {
    const key = rowKeyOf(row);
    const edits: CsvRow = { targetAWSRegion: targetRegion };
    const editedName = clusterNameEdits?.[key];
    if (editedName !== undefined) {
      edits.clusterName = editedName;
    }
    const editedIdentifier = dbIdentifierEdits?.[key];
    if (editedIdentifier !== undefined) {
      edits[ORACLE_ID_COLUMN] = editedIdentifier;
    }
    return { ...row, ...edits };
  });

  const collected = csv.headers.filter(
    (h) => h !== COLLECTOR_CONNECTION_ID_COLUMN,
  );
  const headers = collected.includes('targetAWSRegion')
    ? collected
    : [...collected, 'targetAWSRegion'];

  return serializeCsv(headers, rows);
}
