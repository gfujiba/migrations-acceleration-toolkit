/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { publicProcedure } from '../init.js';
import {
  DiscoveryInputSchema,
  UploadInventoryCsvInputSchema,
  UpdateInventoryRecordInputSchema,
  SubmitInventoryOutputSchema,
  InventoryDataSchema,
  DiscoveryTaskStateSchema,
  GetInventoryTemplateInputSchema,
  InventoryTemplateOutputSchema,
  InventoryFieldDocsOutputSchema,
  type IDiscoveryTaskState,
} from '../schema/discovery.js';
import {
  buildInventoryTemplateCsv,
  buildInventoryTemplateDescriptionCsv,
  getInventoryFieldPurposes,
  INVENTORY_TEMPLATE_FILENAMES,
} from '../schema/inventory-template.js';
import {
  CSV_FIELD_DEFS,
  REQUIRED_CSV_HEADERS,
  InventoryRecordSchema,
  ORACLE_QUESTIONNAIRE_DEFAULTS,
  RETIRED_CSV_HEADERS,
  mergeRecordPreservingAssessment,
  saysNone,
  type IInventoryRecord,
  type CsvFieldType,
} from '../schema/inventory.js';
import {
  SQLSERVER_CSV_FIELD_DEFS,
  SQLSERVER_REQUIRED_CSV_HEADERS,
  SqlServerInventoryRecordSchema,
  SQLSERVER_QUESTIONNAIRE_DEFAULTS,
} from '../schema/sqlserver-inventory.js';
import { loadRevisionHistory } from './revision-history-io.js';
import { findOverriddenManualEdits } from './assessment-overrides.js';
import {
  appendScopedRevisionMetadata,
  deriveInventoryScope,
  findLatestRevisionIdInScope,
  loadRevision,
  saveRevisionInScope,
} from './inventory-io.js';
import { computeFieldDiff } from '../schema/revision-history.js';
import { mergeCollectedRecords } from './inventory-merge.js';
import type { IRevisionMetadata } from '../schema/revision-history.js';
import { loadStageEntities } from './inventory-entities.js';
import { createTaskStateStore } from './task-state-store.js';
import { applyTablesWithoutKeyEdit } from './tables-without-key.js';
import { applyDmsUnsupportedTypeEdit } from './dms-unsupported-types.js';
import { applyTablesWithoutPkListEdit } from './oracle-dms-scope.js';
import {
  listRegionStatuses,
  validateRegions,
} from '../assessment-workflows/region-validation.js';
import { usesRacFeature } from '../assessment-workflows/oracle/config.js';
import { TRPCError } from '@trpc/server';
import {
  checkEditedDbIdentifier,
  dbIdentifierKey,
  normalizeRecordDbIdentifier,
  recordDbIdentifierProblem,
  sharedProjectNameProblem,
} from '../schema/db-identifier.js';
import { TaskTokenInputSchema } from '../schema/task.js';
import { z } from 'zod';

const { ensureTasksDir, readTaskState, writeTaskState } =
  createTaskStateStore<IDiscoveryTaskState>('discovery');

/**
 * Split a CSV line respecting quoted fields (handles commas inside quotes).
 */
function splitCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

/**
 * Validate and coerce a single raw CSV value based on its declared type.
 * Returns the coerced value or undefined + an error message.
 */
function validateField(
  raw: string,
  type: CsvFieldType,
  header: string,
  row: number,
): { value: unknown; error?: string } {
  const isEmpty = raw === '' || raw === undefined;

  switch (type) {
    case 'string':
      return { value: raw };

    case 'boolean': {
      const lower = raw.toLowerCase();
      if (['y', 'yes', 'true', '1'].includes(lower)) return { value: true };
      if (['n', 'no', 'false', '0', ''].includes(lower))
        return { value: false };
      return {
        value: false,
        error: `Row ${row}, "${header}": expected boolean (Y/N) but got "${raw}"`,
      };
    }

    case 'integer': {
      if (isEmpty)
        return {
          value: 0,
          error: `Row ${row}, "${header}": required integer is empty`,
        };
      const num = Number(raw);
      if (isNaN(num))
        return {
          value: 0,
          error: `Row ${row}, "${header}": expected integer but got "${raw}"`,
        };
      if (!Number.isInteger(num))
        return {
          value: Math.round(num),
          error: `Row ${row}, "${header}": expected integer but got float "${raw}", rounded`,
        };
      if (num < 0)
        return {
          value: num,
          error: `Row ${row}, "${header}": expected non-negative integer but got ${num}`,
        };
      return { value: num };
    }

    case 'float': {
      if (isEmpty)
        return {
          value: 0,
          error: `Row ${row}, "${header}": required float is empty`,
        };
      const num = Number(raw);
      if (isNaN(num))
        return {
          value: 0,
          error: `Row ${row}, "${header}": expected number but got "${raw}"`,
        };
      if (num < 0)
        return {
          value: num,
          error: `Row ${row}, "${header}": expected non-negative number but got ${num}`,
        };
      return { value: num };
    }

    case 'percentage': {
      if (isEmpty)
        return {
          value: 0,
          error: `Row ${row}, "${header}": required percentage is empty`,
        };
      const num = Number(raw);
      if (isNaN(num))
        return {
          value: 0,
          error: `Row ${row}, "${header}": expected percentage but got "${raw}"`,
        };
      if (num < 0)
        return {
          value: num,
          error: `Row ${row}, "${header}": percentage cannot be negative (got ${num})`,
        };
      return { value: num };
    }

    case 'list': {
      if (isEmpty || saysNone(raw)) return { value: [] as string[] };
      const items = raw
        .split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
        .map((s) => s.trim().replace(/^"|"$/g, ''))
        .filter((s) => s.length > 0);
      return { value: items };
    }

    default:
      return { value: raw };
  }
}

/**
 * Fill in the assumed default values for any Oracle questionnaire fields the
 * uploaded file did not supply (column absent → field is `undefined`). This
 * persists the backend's assumed defaults on the record so they are visible in
 * the Edit Inventory form / table and used for assessment. Only unset fields
 * are touched — values supplied in the CSV are never overwritten.
 */
function applyOracleQuestionnaireDefaults(
  record: IInventoryRecord,
): IInventoryRecord {
  const filled: Record<string, unknown> = { ...record };

  // "RAC required" asks about the target, but a file collected before the
  // column existed has no answer at all — assume the target keeps what the
  // source runs, so such an inventory assesses the way it used to. A column
  // that IS present and blank is a deliberate "No", like every other
  // questionnaire boolean.
  if (filled.racRequired === undefined) {
    filled.racRequired = usesRacFeature(record.featureUsage);
  }

  for (const [key, value] of Object.entries(ORACLE_QUESTIONNAIRE_DEFAULTS)) {
    if (filled[key] === undefined) filled[key] = value;
  }
  return filled as IInventoryRecord;
}

/**
 * Fill in the assumed default values for any SQL Server questionnaire fields the
 * uploaded file did not supply. `isReadReplicaRequired` and
 * `isRebuildingIndexesOnlineRequired` first fall back to the legacy
 * `readOnlyReplica` / `onlineIndexes` inputs (matching the assessment fallback
 * chain) before the flat default. Only unset fields are touched.
 */
function applySqlServerQuestionnaireDefaults(
  record: IInventoryRecord,
): IInventoryRecord {
  const filled: Record<string, unknown> = { ...record };

  if (filled.isReadReplicaRequired === undefined) {
    filled.isReadReplicaRequired =
      filled.readOnlyReplica ??
      SQLSERVER_QUESTIONNAIRE_DEFAULTS.isReadReplicaRequired;
  }
  if (filled.isRebuildingIndexesOnlineRequired === undefined) {
    filled.isRebuildingIndexesOnlineRequired =
      filled.onlineIndexes ??
      SQLSERVER_QUESTIONNAIRE_DEFAULTS.isRebuildingIndexesOnlineRequired;
  }

  for (const [key, value] of Object.entries(SQLSERVER_QUESTIONNAIRE_DEFAULTS)) {
    if (filled[key] === undefined) filled[key] = value;
  }
  return filled as IInventoryRecord;
}

/** The record fields a file with these headers sets: the mapped field of
 * each known column, and each annotation column under its own name. */
function suppliedFieldsOf(
  headers: ReadonlyArray<string>,
  defs: Record<string, { fieldName: string } | undefined>,
): Set<string> {
  return new Set(headers.filter((h) => h).map((h) => defs[h]?.fieldName ?? h));
}

/**
 * Parse CSV content into inventory records.
 * The CSV uses the "Field Name" column values from the spec as headers.
 * Validates headers, data types, required fields, and value constraints.
 */
function parseCsv(csvContent: string): {
  records: IInventoryRecord[];
  errors: string[];
  renamed?: string[];
  suppliedFields?: Set<string>;
} {
  const errors: string[] = [];
  // Rows whose Database Identifier had its slash replaced, and the row and
  // identifier each projectName was first seen on (dbIdentifierKey).
  const renamed: string[] = [];
  const firstOfKey = new Map<string, { row: number; dbIdentifier: string }>();
  const lines = csvContent
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);

  if (lines.length < 1) {
    errors.push('CSV file is empty');
    return { records: [], errors };
  }

  const headers = splitCsvLine(lines[0]);

  // Validate required headers are present
  const missingHeaders = REQUIRED_CSV_HEADERS.filter(
    (h) => !headers.includes(h),
  );
  if (missingHeaders.length > 0) {
    errors.push(`Missing required columns: ${missingHeaders.join(', ')}`);
    return { records: [], errors };
  }

  // Identify extra (arbitrary) headers not in CSV_FIELD_DEFS. A retired column
  // is not one of them — it is dropped rather than carried through as an
  // annotation nothing reads.
  const annotationFields = new Set(
    headers.filter(
      (h) => h && !CSV_FIELD_DEFS[h] && !RETIRED_CSV_HEADERS.includes(h),
    ),
  );

  if (lines.length < 2) {
    errors.push('CSV file has no data rows');
    return { records: [], errors };
  }

  const records: IInventoryRecord[] = [];

  for (let i = 1; i < lines.length; i++) {
    const values = splitCsvLine(lines[i]);

    // Skip blank rows (all values empty)
    if (values.every((v) => v === '')) continue;

    const record: Record<string, unknown> = {};

    for (let j = 0; j < headers.length; j++) {
      const header = headers[j];
      const raw = values[j] ?? '';

      // Handle arbitrary extra columns as strings
      if (annotationFields.has(header)) {
        if (typeof raw !== 'string') {
          errors.push(
            `Row ${i + 1}, "${header}": expected string but got ${typeof raw}`,
          );
        }
        record[header] = raw;
        continue;
      }

      const def = CSV_FIELD_DEFS[header];
      if (!def) continue;

      // An optional number left blank is "not answered": leave it unset rather
      // than coercing it to 0 with an "empty" warning. For tablesWithoutKeyCount
      // a 0 would read as "every table has a key".
      if (
        def.optional &&
        (raw === '' || raw === undefined) &&
        (def.type === 'integer' || def.type === 'float')
      ) {
        continue;
      }

      // Check required fields
      if (!def.optional && (raw === '' || raw === undefined)) {
        if (def.type !== 'list' && def.type !== 'boolean') {
          errors.push(`Row ${i + 1}, "${header}": required field is empty`);
        }
      }

      const { value, error } = validateField(raw, def.type, header, i + 1);
      if (error) errors.push(error);
      record[def.fieldName] = value;
    }

    // Validate and coerce through InventoryRecordSchema to ensure proper types
    if (record.dbIdentifier) {
      const written = String(record.dbIdentifier);
      let parsed: IInventoryRecord;
      try {
        parsed = InventoryRecordSchema.parse(record);
      } catch (parseError) {
        const message =
          parseError instanceof Error ? parseError.message : String(parseError);
        errors.push(
          `Row ${i + 1}: Schema validation failed for "${written}": ${message}`,
        );
        continue;
      }
      // The same per-record rules as the record edits: a `sqlserver` row of
      // this CSV keeps its identifier (HOST\INSTANCE) as written.
      const normalized = normalizeRecordDbIdentifier(parsed);
      const { dbIdentifier } = normalized;
      const idProblem = recordDbIdentifierProblem(normalized);
      if (idProblem) {
        errors.push(`Row ${i + 1}: ${idProblem}`);
        continue;
      }
      const key = dbIdentifierKey(dbIdentifier);
      const first = firstOfKey.get(key);
      if (first && first.dbIdentifier === dbIdentifier) {
        errors.push(
          `Row ${i + 1}: Database Identifier '${dbIdentifier}' is already used by row ${first.row}. Give each database its own, e.g. <CDB>_<PDB>.`,
        );
        continue;
      }
      if (first) {
        errors.push(
          `Row ${i + 1}: ${sharedProjectNameProblem(dbIdentifier, first.dbIdentifier)} ('${first.dbIdentifier}' is row ${first.row}.)`,
        );
        continue;
      }
      // Reserved only for a row that is kept, so a row refused above does not
      // turn a later, valid one into its "duplicate".
      firstOfKey.set(key, { row: i + 1, dbIdentifier });
      if (dbIdentifier !== written) {
        renamed.push(`Row ${i + 1}: '${written}' → '${dbIdentifier}'`);
      }
      records.push(applyOracleQuestionnaireDefaults(normalized));
    }
  }

  return {
    records,
    errors,
    renamed,
    suppliedFields: suppliedFieldsOf(headers, CSV_FIELD_DEFS),
  };
}

/**
 * Parse a SQL Server-only CSV into inventory records.
 * Uses SQLSERVER_CSV_FIELD_DEFS for column mapping and SqlServerInventoryRecordSchema for validation.
 * Records are stored as IInventoryRecord (via passthrough) with sourceEngine='sqlserver'.
 */
function parseSqlServerOnlyCsv(csvContent: string): {
  records: IInventoryRecord[];
  errors: string[];
  suppliedFields?: Set<string>;
} {
  const errors: string[] = [];
  // Strip BOM if present
  const cleanContent = csvContent.replace(/^\uFEFF/, '');
  const lines = cleanContent
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);

  if (lines.length < 1) {
    errors.push('CSV file is empty');
    return { records: [], errors };
  }

  const headers = splitCsvLine(lines[0]);

  // Validate required headers are present
  const missingHeaders = SQLSERVER_REQUIRED_CSV_HEADERS.filter(
    (h) => !headers.includes(h),
  );
  if (missingHeaders.length > 0) {
    errors.push(`Missing required columns: ${missingHeaders.join(', ')}`);
    return { records: [], errors };
  }

  // Identify extra headers not in SQLSERVER_CSV_FIELD_DEFS
  const annotationFields = new Set(
    headers.filter((h) => h && !SQLSERVER_CSV_FIELD_DEFS[h]),
  );

  if (lines.length < 2) {
    errors.push('CSV file has no data rows');
    return { records: [], errors };
  }

  const records: IInventoryRecord[] = [];

  for (let i = 1; i < lines.length; i++) {
    const values = splitCsvLine(lines[i]);

    // Skip blank rows
    if (values.every((v) => v === '')) continue;

    const record: Record<string, unknown> = {};
    const blankListHeaders: string[] = [];

    for (let j = 0; j < headers.length; j++) {
      const header = headers[j];
      const raw = values[j] ?? '';

      // Handle arbitrary extra columns as strings
      if (annotationFields.has(header)) {
        record[header] = raw;
        continue;
      }

      const def = SQLSERVER_CSV_FIELD_DEFS[header];
      if (!def) continue;

      const { value, error } = validateField(
        raw,
        def.type as CsvFieldType,
        header,
        i + 1,
      );
      if (error) errors.push(error);
      if (
        def.explicitNone &&
        Array.isArray(value) &&
        value.length === 0 &&
        !saysNone(raw)
      ) {
        blankListHeaders.push(header);
      } else if (
        !def.optional &&
        raw === '' &&
        def.type !== 'list' &&
        def.type !== 'boolean'
      ) {
        errors.push(`Row ${i + 1}, "${header}": required field is empty`);
      }
      record[def.fieldName] = value;
    }

    if (record.serverName && blankListHeaders.length > 0) {
      for (const header of blankListHeaders) {
        errors.push(
          `Row ${i + 1}: "${record.serverName}" lists no ${header}, so it was not imported. List at least one, separated by commas, or enter None to only assess this server.`,
        );
      }
      continue;
    }

    // Validate through SqlServerInventoryRecordSchema
    if (record.serverName) {
      try {
        const parsed = SqlServerInventoryRecordSchema.parse(record);
        // Store as IInventoryRecord via passthrough — the Oracle schema fields
        // won't be present but passthrough allows arbitrary extra fields.
        // We use a minimal IInventoryRecord shape with required Oracle fields stubbed.
        const inventoryRecord: IInventoryRecord = {
          dbIdentifier: parsed.serverName,
          clusterName: parsed.serverName,
          dbEngineVersion: parsed.sqlServerCurrentVersion,
          dbEngineEdition: parsed.sqlServerCurrentEdition,
          sourceEngine: 'sqlserver',
          // Oracle-only (DataPump SCHEMA_EXPR / AF3 comparison scope); a
          // SQL Server record never reaches the execution tasks' Oracle path.
          migrationSchemas: [],
          nodeCount: 1,
          pdbCount: 0,
          sgaPgaTotalGb: 0,
          storageAllocatedGb: parsed.totalStorageGb,
          storageUsedGb: parsed.totalDbSizeGb,
          tableCount: 0,
          viewCount: 0,
          indexCount: 0,
          storedProcCount: 0,
          functionCount: 0,
          triggerCount: 0,
          tablesWithoutPk: 0,
          tablesWithoutPkTables: [],
          tablesWithoutKey: [],
          dmsUnsupportedTypeTables: [],
          featureUsage: parsed.enterpriseLevelFeatureUsed,
          dbLinkCount: 0,
          saPrivilegeCount: 0,
          jobCount: 0,
          biComponents: [],
          haSetup: parsed.alwaysOnAgEnabled
            ? 'Always On AG'
            : parsed.alwaysOnFciEnabled
              ? 'Always On FCI'
              : 'None',
          eeFeatureUsage: parsed.enterpriseLevelFeatureUsed,
          clusterVcpuCount: parsed.logicalCpuCount,
          clusterTotalMemoryGb: Math.round(parsed.maxMemorySettingsGb),
          clusterFreeMemoryGb: 0,
          clusterTotalStorageGb: Math.round(parsed.totalStorageGb),
          clusterCpuAvgP99: parsed.cpuPressureUtilization,
          clusterCpuMaxP90: parsed.cpu95Percentile,
          clusterIopsAvgP99: parsed.avgTotalIops,
          clusterIopsMaxP50: parsed.maxTotalIops,
          clusterThroughputAvgP99: parsed.avgThroughputMb,
          clusterThroughputMaxP50: parsed.maxThroughputMb,
          clusterNetThroughputAvg: 0,
          clusterNetThroughputMax: 0,
          dbRedoRateAvgP99: 0,
          dbRedoRateMaxP50: 0,
          targetAWSRegion: parsed.targetAWSRegion ?? 'us-east-1',
          included: true,
          // Spread all SQL Server-specific fields as passthrough data
          ...(parsed as unknown as Record<string, unknown>),
        } as IInventoryRecord;

        records.push(applySqlServerQuestionnaireDefaults(inventoryRecord));
      } catch (parseError) {
        const message =
          parseError instanceof Error ? parseError.message : String(parseError);
        errors.push(
          `Row ${i + 1}: Schema validation failed for "${record.serverName}": ${message}`,
        );
      }
    }
  }

  return {
    records,
    errors,
    suppliedFields: suppliedFieldsOf(headers, SQLSERVER_CSV_FIELD_DEFS),
  };
}

/**
 * Detect CSV format from headers and parse accordingly.
 * SQL Server CSVs have headers starting with "SQL Server" / "Sql server".
 * Otherwise defaults to Oracle.
 */
export function parseInventoryCsv(csvContent: string): {
  records: IInventoryRecord[];
  errors: string[];
  /** Oracle rows whose Database Identifier had its slash replaced. */
  renamed?: string[];
  /** The record fields the file has a column for. */
  suppliedFields?: Set<string>;
} {
  const cleanContent = csvContent.replace(/^\uFEFF/, '');
  const firstLine = cleanContent.split(/\r?\n/)[0] ?? '';
  const headers = splitCsvLine(firstLine);

  const isSqlServer = headers.some((h) => /^sql\s*server/i.test(h));
  if (isSqlServer) {
    return parseSqlServerOnlyCsv(csvContent);
  }

  // Oracle (default)
  return parseCsv(csvContent);
}

// ─── Procedures ──────────────────────────────────────────────────────────────

/**
 * discovery - User task initiator.
 *
 * Stores task state and returns immediately. Waits for user to upload CSV via pilet.
 * Inventory is scoped by the invoking sub-workflow (parent CallActivity path)
 * so sibling sub-workflows in the same migration see independent inventories.
 * If a previous revision for the same scope exists, pre-populates
 * currentRevisionId so the UI shows this activity's existing data.
 */
export const discovery = publicProcedure
  .input(DiscoveryInputSchema)
  .mutation(async (opts) => {
    const { input, token, callback, migrationId, activityId } = opts.input;

    await ensureTasksDir();

    const scope = deriveInventoryScope(activityId);
    const latestRevisionId = await findLatestRevisionIdInScope(
      migrationId,
      scope,
    );

    const taskState: IDiscoveryTaskState = {
      migrationId,
      activityId,
      callback,
      createdAt: new Date().toISOString(),
      status: 'pending',
      currentRevisionId: latestRevisionId,
      sourceEngine: input.sourceEngine,
    };

    await writeTaskState(token, taskState);

    console.log(
      `[Discovery] Created task ${token} for migration ${migrationId}, activity ${activityId}, scope ${scope ?? '(root)'}${latestRevisionId ? `, pre-populated with revision ${latestRevisionId}` : ''}`,
    );

    return {};
  });

/**
 * Get the current state of a discovery task.
 */
export const getDiscoveryState = publicProcedure
  .meta({
    mcp: {
      enabled: true,
      name: 'get_discovery_state',
      description:
        'Get the current state of a discovery task by its token. Returns status, migration ID, and current revision information.',
    },
  })
  .input(TaskTokenInputSchema)
  .output(DiscoveryTaskStateSchema)
  .query(async (opts) => {
    const { token } = opts.input;
    try {
      return await readTaskState(token);
    } catch {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: `Discovery task not found for token: ${token}`,
      });
    }
  });

/** The errors as one paragraph, each ending in a full stop. */
function sentencesOf(errors: string[]): string {
  return errors
    .map((error) => (/[.!?]\)?$/.test(error) ? error : `${error}.`))
    .join(' ');
}

/**
 * Upload CSV content for a discovery task.
 * Parses CSV, validates, creates a new revision.
 */
export const uploadInventoryCsv = publicProcedure
  .input(UploadInventoryCsvInputSchema)
  .mutation(async (opts) => {
    const { token, csvContent, fileName, comment, mode } = opts.input;

    let taskState: IDiscoveryTaskState;
    try {
      taskState = await readTaskState(token);
    } catch {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: `Discovery task not found for token: ${token}`,
      });
    }

    if (taskState.status !== 'pending') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Task has already been completed',
      });
    }

    // Load previous revision for diffing (if exists)
    let previousRecords: IInventoryRecord[] = [];
    if (taskState.currentRevisionId) {
      try {
        const prevData = await loadRevision(
          taskState.migrationId,
          taskState.currentRevisionId,
        );
        previousRecords = prevData.records;
      } catch (error) {
        // Without the previous revision there is nothing to diff against. A
        // merge has nothing to merge into either, and saving the upload
        // alone would drop every database already in the inventory.
        if (mode === 'merge') {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message:
              'The current inventory could not be read, so the collected databases were not added to it. Try again.',
            cause: error,
          });
        }
      }
    }

    // Parse CSV
    const parsed = parseInventoryCsv(csvContent);
    const { renamed } = parsed;
    const errors = [...parsed.errors];

    if (errors.length > 0 && parsed.records.length === 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `CSV validation failed: ${sentencesOf(errors)}`,
      });
    }

    // A replace upload is the whole inventory. A merge adds the uploaded
    // databases to it and updates those already there, keeping the rest.
    let records = parsed.records;
    let addedCount = records.length;
    let updatedCount = 0;
    if (mode === 'merge') {
      const merged = mergeCollectedRecords(
        previousRecords,
        parsed.records,
        parsed.suppliedFields ?? new Set(),
      );
      if (merged.addedCount + merged.updatedCount === 0) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `No database was imported: ${sentencesOf([...errors, ...merged.conflicts])}`,
        });
      }
      records = merged.records;
      addedCount = merged.addedCount;
      updatedCount = merged.updatedCount;
      errors.push(...merged.conflicts);
    }

    const scope = deriveInventoryScope(taskState.activityId);

    // Save as new revision scoped to this task's sub-workflow
    const { revisionId } = await saveRevisionInScope(
      taskState.migrationId,
      records,
      fileName,
      scope,
    );

    // Compute per-record diffs against previous revision by dbIdentifier
    const previousByDbId = new Map<
      string,
      { record: IInventoryRecord; index: number }
    >();
    for (let i = 0; i < previousRecords.length; i++) {
      previousByDbId.set(previousRecords[i].dbIdentifier, {
        record: previousRecords[i],
        index: i,
      });
    }

    const recordChanges: IRevisionMetadata['recordChanges'] = [];
    for (let i = 0; i < records.length; i++) {
      const newRecord = records[i];
      const prev = previousByDbId.get(newRecord.dbIdentifier);
      if (prev) {
        const changes = computeFieldDiff(prev.record, newRecord);
        if (changes.length > 0) {
          recordChanges.push({
            recordIndex: i,
            dbIdentifier: newRecord.dbIdentifier,
            changes,
          });
        }
      } else {
        // New record — treat all fields as changes from undefined
        const changes = computeFieldDiff({} as IInventoryRecord, newRecord);
        if (changes.length > 0) {
          recordChanges.push({
            recordIndex: i,
            dbIdentifier: newRecord.dbIdentifier,
            changes,
          });
        }
      }
    }

    const metadata: IRevisionMetadata = {
      revisionId,
      timestamp: new Date().toISOString(),
      editSource: mode === 'merge' ? 'collector_import' : 'file_upload',
      comment,
      recordChanges,
    };
    await appendScopedRevisionMetadata(taskState.migrationId, metadata, scope);

    taskState.currentRevisionId = revisionId;
    await writeTaskState(token, taskState);

    console.log(
      `[Discovery] Uploaded ${records.length} records for migration ${taskState.migrationId}, revision ${revisionId}`,
    );

    return {
      revisionId,
      recordCount: records.length,
      addedCount,
      updatedCount,
      warnings: errors.length > 0 ? errors : undefined,
      renamed: renamed && renamed.length > 0 ? renamed : undefined,
    };
  });

/**
 * Get current inventory data for a task.
 */
export const getInventory = publicProcedure
  .meta({
    mcp: {
      enabled: true,
      name: 'get_inventory',
      description:
        'Get the current inventory data for a discovery task. Returns the inventory records from the latest uploaded revision.',
    },
  })
  .input(TaskTokenInputSchema)
  .output(InventoryDataSchema)
  .query(async (opts) => {
    const { token } = opts.input;

    let taskState: IDiscoveryTaskState;
    try {
      taskState = await readTaskState(token);
    } catch {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: `Discovery task not found for token: ${token}`,
      });
    }

    if (!taskState.currentRevisionId) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'No inventory data uploaded yet',
      });
    }

    return loadRevision(taskState.migrationId, taskState.currentRevisionId);
  });

/**
 * Update a single inventory record. Creates a new revision.
 */
export const updateInventoryRecord = publicProcedure
  .input(UpdateInventoryRecordInputSchema)
  .mutation(async (opts) => {
    const { token, recordIndex, comment, resolvedField } = opts.input;

    let taskState: IDiscoveryTaskState;
    try {
      taskState = await readTaskState(token);
    } catch {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: `Discovery task not found for token: ${token}`,
      });
    }

    if (taskState.status !== 'pending') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Task has already been completed',
      });
    }

    if (!taskState.currentRevisionId) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'No inventory data uploaded yet',
      });
    }

    // Load current revision
    const currentData = await loadRevision(
      taskState.migrationId,
      taskState.currentRevisionId,
    );

    if (recordIndex < 0 || recordIndex >= currentData.records.length) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Record index ${recordIndex} out of range (0-${currentData.records.length - 1})`,
      });
    }

    const checked = checkEditedDbIdentifier(
      currentData.records,
      recordIndex,
      opts.input.record,
    );
    if (checked.problem !== undefined) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: checked.problem });
    }
    const { record } = checked;
    const oldRecord = currentData.records[recordIndex];

    // Update the record, preserving any existing assessment fields
    const updatedRecords = [...currentData.records];
    updatedRecords[recordIndex] = mergeRecordPreservingAssessment(
      currentData.records[recordIndex],
      applyTablesWithoutPkListEdit(
        oldRecord,
        applyDmsUnsupportedTypeEdit(
          oldRecord,
          applyTablesWithoutKeyEdit(oldRecord, record),
        ),
      ),
    );

    const newRecord = updatedRecords[recordIndex];
    const scope = deriveInventoryScope(taskState.activityId);

    // Save as new revision scoped to this task's sub-workflow
    const { revisionId } = await saveRevisionInScope(
      taskState.migrationId,
      updatedRecords,
      currentData.fileName,
      scope,
    );

    // Compute field diff and append revision metadata
    const changes = computeFieldDiff(oldRecord, newRecord);
    // Force a change entry for the resolved field even if value is unchanged
    if (resolvedField && !changes.some((c) => c.fieldKey === resolvedField)) {
      const currentVal = (newRecord as Record<string, unknown>)[resolvedField];
      changes.push({
        fieldKey: resolvedField,
        previousValue: currentVal,
        newValue: currentVal,
      });
    }
    const metadata: IRevisionMetadata = {
      revisionId,
      timestamp: new Date().toISOString(),
      editSource: 'manual',
      comment,
      recordChanges: [
        {
          recordIndex,
          dbIdentifier: newRecord.dbIdentifier,
          changes,
        },
      ],
    };
    await appendScopedRevisionMetadata(taskState.migrationId, metadata, scope);

    taskState.currentRevisionId = revisionId;
    await writeTaskState(token, taskState);

    console.log(
      `[Discovery] Updated record ${recordIndex} for migration ${taskState.migrationId}, new revision ${revisionId}`,
    );

    return { revisionId, recordCount: updatedRecords.length };
  });

/**
 * Submit inventory - completes the discovery user task.
 * Calls back to MAT with the submitted inventoryRevisionId.
 */
export const submitInventory = publicProcedure
  .input(TaskTokenInputSchema)
  .output(SubmitInventoryOutputSchema)
  .mutation(async (opts) => {
    const { token } = opts.input;

    let taskState: IDiscoveryTaskState;
    try {
      taskState = await readTaskState(token);
    } catch {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: `Discovery task not found for token: ${token}`,
      });
    }

    if (taskState.status !== 'pending') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Task already completed with status: ${taskState.status}`,
      });
    }

    if (!taskState.currentRevisionId) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'No inventory data uploaded yet. Please upload a CSV first.',
      });
    }

    const inventoryRevisionId = taskState.currentRevisionId;

    // Check for unresolved conflicts in revision history: fields whose last
    // manual edit was subsequently overridden by a non-manual (assessment) edit.
    const history = await loadRevisionHistory(taskState.migrationId);
    const conflicts = findOverriddenManualEdits(history);
    if (conflicts.length > 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Cannot submit: ${conflicts.length} unresolved conflict(s) found. Please resolve all field conflicts before submitting.`,
      });
    }

    // Fail fast on invalid / not-enabled target regions so the clear, actionable
    // message surfaces at submit time rather than deep inside the per-record
    // sizing calls during assessment. Mirror the per-engine defaulting the
    // assessment applies (SQL Server falls back to us-east-1 when unset) so the
    // region validated here matches the one assessed.
    try {
      const submittedData = await loadRevision(
        taskState.migrationId,
        inventoryRevisionId,
      );
      const includedRegions = submittedData.records
        .filter((record) => record.included !== false)
        .map((record) =>
          record.sourceEngine === 'sqlserver'
            ? (record.targetAWSRegion ?? 'us-east-1')
            : record.targetAWSRegion,
        );
      const regionErrors = await validateRegions(includedRegions);
      if (regionErrors.size > 0) {
        const message = Array.from(regionErrors.values())
          .map((e) => e.message)
          .join(' ');
        throw new TRPCError({ code: 'BAD_REQUEST', message });
      }
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      // A failure to load/validate (e.g. the DescribeRegions call itself) must
      // not block submission — the assessment step re-validates.
      console.warn(
        `[Discovery] Region validation skipped for token ${token}:`,
        error,
      );
    }

    // Update task state
    taskState.status = 'completed';
    taskState.submittedRevisionId = inventoryRevisionId;
    await writeTaskState(token, taskState);

    console.log(
      `[Discovery] Submitted revision ${inventoryRevisionId} for migration ${taskState.migrationId}`,
    );

    // Push current inventory to the platform. At discovery, records are newly
    // identified, so the stage default status is `discovered`.
    const entities = await loadStageEntities(
      taskState.migrationId,
      inventoryRevisionId,
      'discovered',
    );

    // Call back to MAT with the result
    try {
      const response = await fetch(taskState.callback, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          status: 'success',
          output: { inventoryRevisionId, entities },
        }),
      });

      if (!response.ok) {
        console.error(
          `[Discovery] Callback failed for token ${token}: ${response.status} ${response.statusText}`,
        );
      } else {
        console.log(`[Discovery] Callback successful for token ${token}`);
      }
    } catch (error) {
      console.error(`[Discovery] Callback error for token ${token}:`, error);
    }

    return { status: 'completed', inventoryRevisionId };
  });

/**
 * List AWS regions for the Target AWS Region dropdown. Backed by
 * `ec2:DescribeRegions (AllRegions: true)` so opt-in regions the account has
 * not enabled are included (flagged `usable: false`), letting the UI show but
 * visually distinguish them rather than hiding them entirely.
 */
export const listTargetRegions = publicProcedure
  .output(
    z.object({
      regions: z.array(
        z.object({
          region: z.string(),
          usable: z.boolean(),
          optInStatus: z.string(),
        }),
      ),
    }),
  )
  .query(async () => {
    const regions = await listRegionStatuses();
    return { regions };
  });

/**
 * Return the blank inventory CSV template for the requested source engine.
 * The header row is derived from the same CSV field-definition maps the upload
 * parser uses, so the template always matches what the engine accepts.
 */
export const getInventoryTemplate = publicProcedure
  .input(GetInventoryTemplateInputSchema)
  .output(InventoryTemplateOutputSchema)
  .query(async (opts) => {
    const { engine } = opts.input;
    return {
      fileName: INVENTORY_TEMPLATE_FILENAMES[engine].template,
      content: buildInventoryTemplateCsv(engine),
    };
  });

/**
 * Return the inventory field-description CSV for the requested source engine —
 * one row per accepted column describing its type, whether it is mandatory,
 * its valid range, and its purpose.
 */
export const getInventoryTemplateDescription = publicProcedure
  .input(GetInventoryTemplateInputSchema)
  .output(InventoryTemplateOutputSchema)
  .query(async (opts) => {
    const { engine } = opts.input;
    return {
      fileName: INVENTORY_TEMPLATE_FILENAMES[engine].description,
      content: buildInventoryTemplateDescriptionCsv(engine),
    };
  });

/**
 * Return per-field purpose text for the requested engine, keyed by field name.
 * Powers the inventory table's per-column tooltips; the text is the same as the
 * "Purpose" column of the downloadable field-description file.
 */
export const getInventoryFieldDocs = publicProcedure
  .input(GetInventoryTemplateInputSchema)
  .output(InventoryFieldDocsOutputSchema)
  .query(async (opts) => {
    return { purposes: getInventoryFieldPurposes(opts.input.engine) };
  });
