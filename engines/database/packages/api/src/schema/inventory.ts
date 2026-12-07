/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { z } from 'zod';
import {
  DeploymentEnvironmentSchema,
  RECOMMENDATION_OVERRIDE_KEYS,
} from '../assessment-workflows/types';
import {
  AWS_REGION_RE,
  AWS_REGION_RULE,
  isTargetVpcCidr,
  TARGET_VPC_CIDR_RULE,
} from './execution-settings';

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Coerce a value to a string array.
 * Accepts: string[] (pass-through), string (split by comma), or other (wrap in array).
 */
const csvListSchema = z
  .preprocess((val) => {
    if (Array.isArray(val))
      return val
        .map((s) => (typeof s === 'string' ? s.trim() : s))
        .filter((s) => s !== '');
    if (typeof val === 'string')
      return val
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    return [];
  }, z.array(z.string()))
  .describe('Comma-separated list of values');

/** A list written as None lists nothing. */
export function saysNone(text: string): boolean {
  return text.trim().toLowerCase() === 'none';
}

/**
 * Coerce a value to boolean.
 * Accepts: boolean (pass-through), string "true"/"false"/"yes"/"no"/"y"/"n"/
 * "1"/"0", number 0/1.
 *
 * `Y`/`N` are accepted because they are how operators actually fill in a CSV
 * inventory, and the previous behaviour was to fold every unrecognised string
 * to `false`. That is the worst possible handling here: `z.preprocess` counts
 * the coercion as a success, so `included: 'Y'` produced `included: false` with
 * no error and no warning, and the DB silently disappeared from assessment —
 * "13 rows uploaded, 0 warnings, 0 errors" with empty results, a symptom that
 * points nowhere near its cause.
 *
 * A *non-empty* string that still matches nothing is now left for `z.boolean()`
 * to reject, so a typo like `Ture` surfaces as a validation error naming the
 * field rather than being rounded down to `false`. An empty or blank cell keeps
 * folding to `false`: that is how a CSV represents "not answered", and it is not
 * a typo to report.
 */
const BOOLEAN_TRUE_STRINGS = new Set(['true', 'yes', 'y', '1', 'on']);
const BOOLEAN_FALSE_STRINGS = new Set(['false', 'no', 'n', '0', 'off']);

const coercedBoolean = z.preprocess((val) => {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const normalized = val.trim().toLowerCase();
    if (normalized === '') return false;
    if (BOOLEAN_TRUE_STRINGS.has(normalized)) return true;
    if (BOOLEAN_FALSE_STRINGS.has(normalized)) return false;
    // Deliberately returned unchanged so z.boolean() reports it.
    return val;
  }
  if (typeof val === 'number') return val !== 0;
  return false;
}, z.boolean());

/** Percentage value 0-1 (or potentially >1 for IOPS-style metrics) */
const percentageSchema = z
  .number()
  .min(0)
  .describe('Percentage / metric value');

/** Non-negative float */
const nonNegFloat = z.number().min(0);

/** Non-negative integer */
const nonNegInt = z.number().int().min(0);

// ─── Inventory Record Schema ─────────────────────────────────────────────────

/**
 * Schema for a single inventory record matching the
 * "oracle db migration input.csv" specification.
 */
export const InventoryRecordSchema = z
  .object({
    // ── ID scope ───────────────────────────────────────────────────────────────
    dbIdentifier: z.string().min(1).describe('Database Identifier'),
    clusterName: z.string().min(1).describe('Cluster Name'),
    sourceHost: z
      .string()
      .optional()
      .describe(
        'Source Host — the host MAT connects to. Databases on the same host share its limit on DataPump Exports running at once.',
      ),
    /** The listener port the Collector connected to. With `sourceHost` and
     * `cdbName` it tells a database collected again from one of the same
     * name on another instance of the host. */
    sourcePort: z
      .number()
      .int()
      .min(1)
      .max(65535)
      .optional()
      .describe('Source Port — the listener port MAT connects to'),
    cdbName: z.string().optional().describe('CDB Name'),
    /** The Source service name the generated DMS Source endpoint connects to
     * (`databaseName`). The Collector seeds it from the same CON_NAME as
     * `dbIdentifier`, but it is a separate field because `dbIdentifier` is
     * renameable while the service name is not. Empty falls back to
     * `dbIdentifier`. */
    sourceServiceName: z.string().optional().describe('Source Service Name'),
    sourceEngine: z
      .enum(['oracle', 'sqlserver'])
      .default('oracle')
      .describe('Source database engine type'),
    /** Application schemas to migrate. `dbIdentifier` is a database/PDB name,
     * NOT a schema name, so the execution tasks can't derive this — DataPump's
     * SCHEMA_EXPR filter (§6.4.1 B1) and AF3's row-count/checksum comparison
     * (§6.4.1 F3) both need the actual owners. Collected by discovery
     * (system schemas excluded) and overridable in Review Inventory. Empty
     * means "not yet discovered" and is rejected at execution time rather than
     * silently exporting nothing. */
    migrationSchemas: csvListSchema
      .default([])
      .describe('Application schemas to migrate'),

    // ── Cluster scope ──────────────────────────────────────────────────────────
    dbEngineVersion: z.string().min(1).describe('Database Engine Version'),
    dbEngineEdition: z.string().min(1).describe('Database Engine Edition'),
    nodeCount: nonNegInt.describe('Number of Nodes'),
    pdbCount: nonNegInt.describe('Total PDB Count'),

    // ── DB scope ───────────────────────────────────────────────────────────────
    sgaPgaTotalGb: nonNegFloat.describe('SGA+PGA Total (GB)'),
    storageAllocatedGb: nonNegFloat.describe('Storage Allocated (GB)'),
    storageUsedGb: nonNegFloat.describe('Storage Used (GB)'),
    tableCount: nonNegInt.describe('Table Count'),
    viewCount: nonNegInt.describe('Views Count'),
    indexCount: nonNegInt.describe('Index Count'),
    storedProcCount: nonNegInt.describe('SP Count'),
    functionCount: nonNegInt.describe('Function Count'),
    triggerCount: nonNegInt.describe('Triggers Count'),
    tablesWithoutPk: nonNegInt.describe('Table w/o PK'),
    // The tables tablesWithoutPk counts, as OWNER.TABLE, so the count can be
    // narrowed to the migration schemas (oracle-dms-scope.ts). Empty when the
    // inventory predates it, in which case the count is used as it is.
    tablesWithoutPkTables: csvListSchema
      .default([])
      .describe('Table w/o PK List (OWNER.TABLE)'),
    // Absent (not 0) when the inventory predates this column or was filled in
    // by hand: "not collected" must not read as "every table has a key".
    tablesWithoutKeyCount: nonNegInt.optional().describe('Tables w/o PK or UK'),
    tablesWithoutKey: csvListSchema
      .default([])
      .describe('Tables w/o PK or UK List (OWNER.TABLE)'),
    // Tables with a column AWS DMS does not replicate (BFILE, ROWID, UROWID,
    // ANYDATA, REF, user-defined types): DMS writes NULL to it for every row
    // it applies during CDC. Absent (not 0) when not collected, which keeps
    // Hybrid off just as a non-zero count does (isHybridLocked).
    dmsUnsupportedTypeTableCount: nonNegInt
      .optional()
      .describe('Tables w/ DMS-Unsupported Types'),
    dmsUnsupportedTypeTables: csvListSchema
      .default([])
      .describe('Tables w/ DMS-Unsupported Types List (OWNER.TABLE)'),
    featureUsage: csvListSchema.describe('Feature Usage'),
    dbLinkCount: nonNegInt.describe('DB Link'),
    saPrivilegeCount: nonNegInt.describe('SA privilege'),
    jobCount: nonNegInt.describe('Jobs'),
    biComponents: csvListSchema.describe('BI Components'),
    haSetup: z.string().min(1).describe('HA Setup'),
    eeFeatureUsage: csvListSchema.describe('Ent. Edition feature usage'),

    // ── Cluster resource metrics ───────────────────────────────────────────────
    clusterVcpuCount: nonNegInt.describe('Cluster Aggregated vCPU Count'),
    clusterTotalMemoryGb: nonNegInt.describe(
      'Cluster Aggregated Total Memory (GB)',
    ),
    clusterFreeMemoryGb: nonNegInt.describe(
      'Cluster Aggregated Free Memory (GB)',
    ),
    clusterTotalStorageGb: nonNegInt.describe(
      'Cluster Aggregated Total Storage (GB)',
    ),

    // ── Cluster performance metrics ────────────────────────────────────────────
    clusterCpuAvgP99: percentageSchema.describe(
      'Cluster CPU Average vCPU Usage 99th Percentile',
    ),
    clusterCpuMaxP90: percentageSchema.describe(
      'Cluster CPU Maximum vCPU Usage 90th Percentile',
    ),
    clusterIopsAvgP99: percentageSchema.describe(
      'Cluster IOPS Average 99th Percentile',
    ),
    clusterIopsMaxP50: percentageSchema.describe(
      'Cluster IOPS Maximum 50th Percentile',
    ),
    clusterThroughputAvgP99: percentageSchema.describe(
      'Cluster Throughput Average 99th Percentile (MB/s)',
    ),
    clusterThroughputMaxP50: percentageSchema.describe(
      'Cluster Throughput Maximum 50th Percentile (MB/s)',
    ),
    clusterNetThroughputAvg: nonNegFloat.describe(
      'Cluster Network Throughput Average (MB/s)',
    ),
    clusterNetThroughputMax: nonNegFloat.describe(
      'Cluster Network Throughput Maximum (MB/s)',
    ),

    // ── DB performance metrics (optional per CSV) ──────────────────────────────
    dbCpuAvgP99: percentageSchema
      .optional()
      .describe('DB CPU Average vCPU Usage 99th Percentile'),
    dbCpuMaxP90: percentageSchema
      .optional()
      .describe('DB CPU Maximum vCPU Usage 90th Percentile'),
    dbIopsAvgP99: percentageSchema
      .optional()
      .describe('DB IOPS Average 99th Percentile'),
    dbIopsMaxP50: percentageSchema
      .optional()
      .describe('DB IOPS Maximum 50th Percentile'),
    dbThroughputAvgP99: percentageSchema
      .optional()
      .describe('DB Throughput Average 99th Percentile (MB/s)'),
    dbThroughputMaxP50: percentageSchema
      .optional()
      .describe('DB Throughput Maximum 50th Percentile (MB/s)'),
    dbRedoRateAvgP99: percentageSchema.describe(
      'DB RedoRate Average 99th Percentile (MB/s)',
    ),
    dbRedoRateMaxP50: percentageSchema.describe(
      'DB RedoRate Maximum 50th Percentile (MB/s)',
    ),

    // ── Questionnaires ─────────────────────────────────────────────────────────
    isIsvCotsApplication: coercedBoolean
      .optional()
      .describe('isIsvCotsApplication'),
    isCompatibleWithMinimumVersion: coercedBoolean
      .optional()
      .describe('isCompatibleWithMinimumVersion'),
    isCOTSApplicationCompatibleWithMinimumSupportedVersion: coercedBoolean
      .optional()
      .describe('isCOTSApplicationCompatibleWithMinimumSupportedVersion'),
    osLevelAccessRequired: coercedBoolean
      .optional()
      .describe('osLevelAccessRequired'),
    systemAccessRequired: coercedBoolean
      .optional()
      .describe('systemAccessRequired'),
    preferLicenseIncluded: coercedBoolean
      .optional()
      .describe('preferLicenseIncluded'),
    optimiseForLicense: coercedBoolean
      .optional()
      .describe('optimiseForLicense'),
    isReadReplicaRequired: coercedBoolean
      .optional()
      .describe('isReadReplicaRequired'),
    readReplicaCount: z.coerce
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe(
        'Number of read-replica instances required (0-100). Defaults to 0; ' +
          'set to 1 when "Require Read Replica" is Yes.',
      ),
    preferEnterpriseEdition: coercedBoolean
      .optional()
      .describe('preferEnterpriseEdition'),
    minimalCutoverDowntimeRequired: coercedBoolean
      .optional()
      .describe('minimalCutoverDowntimeRequired'),
    preferGoldenGate: coercedBoolean.optional().describe('preferGoldenGate'),
    /** Whether the TARGET has to run a RAC cluster. Not a source property —
     * source RAC usage is read from `featureUsage` — and it takes precedence
     * over it when the assessment decides the target. */
    racRequired: coercedBoolean.optional().describe('racRequired'),
    requireMultiAZ: coercedBoolean.optional().describe('requireMultiAZ'),
    targetAWSRegion: z
      .string()
      .regex(AWS_REGION_RE, { message: AWS_REGION_RULE })
      .describe('targetAWSRegion'),
    /** The range Data Migration Settings starts from for the VPC the
     * generated network stack creates; unset, MAT suggests one there. Per
     * record because every record gets its own VPC. Not a `rec*` field, so
     * Re-assess leaves it alone; an empty string from a cleared form field
     * means "not set", and every reader treats it so
     * (`targetVpcCidr?.trim() || undefined`). */
    // Not .transform() / z.preprocess: /.mat/tasks serialises this schema with
    // z.toJSONSchema, which throws on a transform (routes/mat.ts), and
    // preprocess types the input as `unknown`, making the key required in
    // every `.output()` schema that embeds this record.
    targetVpcCidr: z
      .string()
      .trim()
      .refine((v) => v === '' || isTargetVpcCidr(v), {
        message: TARGET_VPC_CIDR_RULE,
      })
      .optional()
      .describe('Target VPC CIDR'),
    environment: DeploymentEnvironmentSchema.optional().describe(
      'Deployment environment',
    ),
    cutoverWindowMinutes: nonNegFloat
      .optional()
      .describe(
        'Customer allowed cutover downtime in minutes (Q1 input, DMS integration design §6.6.2)',
      ),
    routeBCostThresholdUsd: nonNegFloat
      .optional()
      .describe(
        'Customer $ ceiling for Route B stranded-EBS debt over the retention horizon (§6.1.6)',
      ),
    routeBRetentionMonths: nonNegFloat
      .optional()
      .describe(
        'Months over which to project Route B stranded-EBS cost, defaults to 12 (§6.1.6)',
      ),

    // ── Tags ────────────────────────────────────────────────────────────────────
    tags: csvListSchema
      .optional()
      .describe(
        'User-defined tags for categorisation. Tags do not affect assessment or re-assessment.',
      ),

    // ── Inclusion flag ──────────────────────────────────────────────────────────
    included: coercedBoolean
      .default(true)
      .describe(
        'Whether this database is included in assessment and IaC generation. Defaults to true.',
      ),

    // ── Assessment (populated later) ───────────────────────────────────────────
    assessmentStatus: z.string().optional().describe('Assessment status'),
    assessmentStatusReason: z
      .string()
      .optional()
      .describe('Assessment status reason (human-readable message)'),
    assessmentErrorCode: z
      .string()
      .optional()
      .describe(
        'Assessment error code (machine-readable, e.g. VERSION_UPGRADE_COTS_VERSION_INCOMPATIBLE)',
      ),
    assessmentEventTrail: z
      .preprocess((val) => {
        if (Array.isArray(val)) return val;
        if (typeof val === 'string') {
          // Handle comma-separated string or empty string
          return val
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        }
        return [];
      }, z.array(z.string()))
      .optional()
      .describe('Assessment event trail (log of assessment decisions)'),

    // ── Recommendation (populated by assessment) ─────────────────────────────
    recTargetPlatform: z
      .string()
      .optional()
      .describe('Recommended target platform'),
    recTargetVersion: z
      .number()
      .optional()
      .describe('Recommended target version'),
    recIsUpgradeRequired: z
      .boolean()
      .optional()
      .describe('Is version upgrade required'),
    recUpgradeNotes: z.string().optional().describe('Version upgrade notes'),
    recEdition: z.string().optional().describe('Recommended edition'),
    recMigrationStrategy: z
      .string()
      .optional()
      .describe('Recommended migration strategy'),
    recInstanceType: z
      .string()
      .optional()
      .describe('Recommended RDS instance type'),
    recReadReplicaInstanceType: z
      .string()
      .optional()
      .describe('Recommended read-replica RDS instance type'),
    recReadReplicaCount: z
      .number()
      .optional()
      .describe('Recommended number of read-replica instances'),
    recInstanceVcpu: z
      .number()
      .optional()
      .describe('Recommended instance vCPU count'),
    recInstanceMemoryGib: z
      .number()
      .optional()
      .describe('Recommended instance memory (GiB)'),
    recPricingYearlyUSD: z
      .number()
      .optional()
      .describe('Recommended instance on-demand yearly cost (USD)'),
    recPricingRi1yrFullUpfrontYearlyUSD: z
      .number()
      .optional()
      .describe(
        'Recommended instance yearly cost (USD) with 1-year reserved instance, full upfront',
      ),
    recPricingRi3yrFullUpfrontYearlyUSD: z
      .number()
      .optional()
      .describe(
        'Recommended instance yearly cost (USD) with 3-year reserved instance, full upfront',
      ),
    recPricingRi3yrPartialUpfrontYearlyUSD: z
      .number()
      .optional()
      .describe(
        'Recommended instance yearly cost (USD) with 3-year reserved instance, partial upfront',
      ),
    recPricingRi3yrPartialUpfrontRecurringYearlyUSD: z
      .number()
      .optional()
      .describe(
        'Recurring yearly cost (USD) paid monthly for 3-year reserved instance, partial upfront (excludes the upfront payment)',
      ),
    recPricingSavingsPlan1yrYearlyUSD: z
      .number()
      .optional()
      .describe(
        'Recommended instance yearly cost (USD) with a 1-year, No Upfront RDS Database Savings Plan (instance price only)',
      ),
    recStorageYearlyUSD: z
      .number()
      .optional()
      .describe(
        'Estimated yearly storage cost (USD) including provisioned IOPS and throughput',
      ),
    recSourceLaborYearlyUSD: z
      .number()
      .optional()
      .describe(
        'Estimated yearly labor cost (USD) to operate the source database, from the DBC calculator (AWS deployments only)',
      ),
    recTargetLaborYearlyUSD: z
      .number()
      .optional()
      .describe(
        'Estimated yearly labor cost (USD) to operate the recommended AWS target at its recommended vCPU count, from the DBC calculator (AWS deployments only)',
      ),
    recStorageType: z
      .string()
      .optional()
      .describe('Recommended storage type (gp3, gp2, io1, io2)'),
    recStorageSizeGB: z
      .number()
      .optional()
      .describe('Recommended storage size in GB'),
    recStorageIOPS: z
      .number()
      .optional()
      .describe('Recommended provisioned IOPS'),
    recStorageThroughputMiBps: z
      .number()
      .optional()
      .describe('Recommended provisioned throughput in MiB/s'),
    recStorageVolumeCount: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Number of RDS storage volumes'),
    recRouteBStrandedGbPerDb: z
      .number()
      .optional()
      .describe('Projected stranded EBS GB per DB under Route B (§6.1.6)'),
    recRouteBProjectedCostUsd: z
      .number()
      .optional()
      .describe(
        'Projected cumulative Route B stranded-EBS cost (USD) over the retention horizon (§6.1.6)',
      ),
    recRouteBExceedsCostThreshold: z
      .boolean()
      .optional()
      .describe(
        'Whether the Route B cost projection exceeds the customer-configured threshold (§6.1.6); advisory only',
      ),
    recStoragePerVolumeGiB: z
      .number()
      .optional()
      .describe('Per-volume storage size in GiB'),
    recRequireMultiAZ: z
      .boolean()
      .optional()
      .describe('Whether Multi-AZ deployment is required'),
  })
  .passthrough();

export type IInventoryRecord = z.TypeOf<typeof InventoryRecordSchema>;

/** Any engine's record as an edit gives it, where None alone lists no Migration Databases, as in the CSV. */
export const EditedInventoryRecordSchema = InventoryRecordSchema.overwrite(
  (record) => {
    const { migrationDatabases } = record as { migrationDatabases?: unknown };
    return Array.isArray(migrationDatabases) &&
      migrationDatabases.length === 1 &&
      saysNone(String(migrationDatabases[0]))
      ? { ...record, migrationDatabases: [] }
      : record;
  },
);

/**
 * Default values assumed for the Oracle user-questionnaire fields when the
 * uploaded inventory file does not supply them (column absent).
 *
 * These are applied at parse time (see `discovery.ts`) so the assumed defaults
 * are persisted on the record and therefore visible in the Edit Inventory form
 * and the inventory table — and used for assessment. The values MUST match the
 * `?? default` fallbacks in `assessment.ts` `assessOracleRecord` so display and
 * assessment always agree. `targetAWSRegion` is required (no default) and
 * `environment` intentionally has no default.
 *
 * `racRequired` is listed here as the final fallback only: it first falls back
 * to the source's own RAC feature usage (see `discovery.ts`), so an inventory
 * collected before the column existed keeps the outcome it had.
 */
export const ORACLE_QUESTIONNAIRE_DEFAULTS: Partial<IInventoryRecord> = {
  isIsvCotsApplication: false,
  isCompatibleWithMinimumVersion: false,
  isCOTSApplicationCompatibleWithMinimumSupportedVersion: false,
  osLevelAccessRequired: false,
  systemAccessRequired: false,
  preferLicenseIncluded: false,
  optimiseForLicense: false,
  isReadReplicaRequired: false,
  readReplicaCount: 0,
  preferEnterpriseEdition: false,
  minimalCutoverDowntimeRequired: false,
  preferGoldenGate: false,
  racRequired: false,
  requireMultiAZ: false,
};

/**
 * CSV columns the engine used to accept and no longer does. They are ignored on
 * upload rather than kept as free-text annotation columns, so an inventory file
 * produced before they were retired does not grow a stray column in Review
 * Inventory that nothing reads.
 *
 * `isRacCluster` duplicated the `Real Application Clusters (RAC)` entry of
 * `featureUsage`, which is now the only place source RAC usage is read from.
 * Whether the TARGET needs RAC is the separate `racRequired` questionnaire.
 */
export const RETIRED_CSV_HEADERS: ReadonlyArray<string> = ['isRacCluster'];

// ─── Assessment status values ────────────────────────────────────────────────

/** `assessmentStatus` of a record the assessment sized successfully. */
export const ASSESSMENT_STATUS_SUCCESS = 'success';

/** `assessmentStatus` of a record the assessment could not complete. */
export const ASSESSMENT_STATUS_FAILURE = 'failure';

/**
 * `assessmentStatus` of a record whose inputs a user corrected by hand after a
 * failed assessment, and which is therefore waiting to be re-assessed.
 *
 * Deliberately NOT one of the "incomplete" statuses: a corrected row is the one
 * thing a re-assessment must include, so it must not be swept up by the
 * exclude-incomplete prompt on the review-assessment-issues page.
 */
export const ASSESSMENT_STATUS_PENDING = 'pending';

/**
 * Whether a status means "an assessment ran and did not succeed" — the state the
 * review-assessment-issues page offers to exclude from a re-assessment.
 *
 * Both an unset status (nothing assessed yet) and {@link
 * ASSESSMENT_STATUS_PENDING} (corrected, awaiting re-assessment) are excluded;
 * anything else is treated as incomplete so an unrecognised status errs towards
 * needing attention.
 */
export function isIncompleteAssessmentStatus(
  status: string | undefined,
): boolean {
  return (
    !!status &&
    status !== ASSESSMENT_STATUS_SUCCESS &&
    status !== ASSESSMENT_STATUS_PENDING
  );
}

/**
 * Move a record whose assessment did not succeed into {@link
 * ASSESSMENT_STATUS_PENDING}, clearing the failure detail the user's correction
 * has just invalidated (mirroring what a successful assessment writes). Records
 * that already succeeded, or that were never assessed, are returned untouched.
 *
 * The superseded reason/code are not lost — the revision history keeps them.
 */
export function markRecordPendingReassessment<T extends IInventoryRecord>(
  record: T,
): T {
  if (!isIncompleteAssessmentStatus(record.assessmentStatus)) return record;
  return {
    ...record,
    assessmentStatus: ASSESSMENT_STATUS_PENDING,
    assessmentStatusReason: '',
    assessmentErrorCode: undefined,
  };
}

// ─── Assessment-protected field keys ─────────────────────────────────────────

/**
 * Assessment status fields — populated by the assessment engine.
 * These should NOT be editable in discovery or review-assessment-issues tasks.
 */
export const ASSESSMENT_STATUS_FIELDS: (keyof IInventoryRecord)[] = [
  'assessmentStatus',
  'assessmentStatusReason',
  'assessmentErrorCode',
];

/**
 * Recommendation fields — populated by the assessment engine.
 * These should NOT be editable in discovery or review-assessment-issues tasks.
 */
export const RECOMMENDATION_FIELDS: (keyof IInventoryRecord)[] = [
  'recTargetPlatform',
  'recTargetVersion',
  'recIsUpgradeRequired',
  'recUpgradeNotes',
  'recEdition',
  'recMigrationStrategy',
  'recInstanceType',
  'recReadReplicaInstanceType',
  'recReadReplicaCount',
  'recInstanceVcpu',
  'recInstanceMemoryGib',
  'recStorageVolumeCount',
  'recStoragePerVolumeGiB',
  'recRequireMultiAZ',
];

/**
 * Recommendation *lever* fields — the only recommendation fields a user may
 * manually override and have fed back into a re-assessment as a fixed input.
 * Derived from {@link RECOMMENDATION_OVERRIDE_KEYS} so the two never drift.
 *
 * Editing any other recommendation field has no effect (it is recomputed every
 * assessment pass), so only these are exposed as editable in the review UI.
 */
export const RECOMMENDATION_OVERRIDE_FIELDS: (keyof IInventoryRecord)[] =
  Object.keys(RECOMMENDATION_OVERRIDE_KEYS) as (keyof IInventoryRecord)[];

/** Fast-lookup set form of {@link RECOMMENDATION_OVERRIDE_FIELDS}. */
export const RECOMMENDATION_OVERRIDE_FIELD_SET: Set<string> = new Set(
  RECOMMENDATION_OVERRIDE_FIELDS as string[],
);

/**
 * All recommendation (`rec*`) fields, derived directly from the Zod schema so
 * this list never drifts as fields are added/removed. Every recommendation
 * field is explicitly declared in {@link InventoryRecordSchema} (the
 * `.passthrough()` only affects unknown runtime keys), so `.shape` is the
 * authoritative source.
 */
export const ALL_RECOMMENDATION_FIELDS: (keyof IInventoryRecord)[] =
  Object.keys(InventoryRecordSchema.shape).filter((k) =>
    k.startsWith('rec'),
  ) as (keyof IInventoryRecord)[];

/**
 * Recommendation fields that are *derived* — recomputed from the lever fields
 * on every assessment pass and therefore never honored as manual overrides.
 * Edits to these must be ignored (preserved from the previous record).
 *
 * Computed as "all recommendation fields minus the lever fields", so adding a
 * new `rec*` field to the schema automatically classifies it as derived unless
 * it is also added to {@link RECOMMENDATION_OVERRIDE_KEYS}.
 */
export const DERIVED_RECOMMENDATION_FIELDS: (keyof IInventoryRecord)[] =
  ALL_RECOMMENDATION_FIELDS.filter(
    (f) => !RECOMMENDATION_OVERRIDE_FIELD_SET.has(f as string),
  );

/** Fast-lookup set form of {@link DERIVED_RECOMMENDATION_FIELDS}. */
export const DERIVED_RECOMMENDATION_FIELD_SET: Set<string> = new Set(
  DERIVED_RECOMMENDATION_FIELDS as string[],
);

/**
 * All assessment-related fields that should be protected from user edits
 * in discovery and review-assessment-issues tasks.
 */
export const PROTECTED_ASSESSMENT_FIELDS: Set<string> = new Set([
  ...ASSESSMENT_STATUS_FIELDS,
  ...RECOMMENDATION_FIELDS,
] as string[]);

/**
 * Merge an incoming record update with an existing record, preserving
 * protected assessment fields from the existing record.
 * Used by discovery and review-assessment-issues update procedures.
 */
export function mergeRecordPreservingAssessment(
  existing: IInventoryRecord,
  incoming: IInventoryRecord,
): IInventoryRecord {
  const merged = { ...incoming };
  for (const field of PROTECTED_ASSESSMENT_FIELDS) {
    if (field in existing) {
      (merged as Record<string, unknown>)[field] = (
        existing as Record<string, unknown>
      )[field];
    }
  }
  return merged;
}

/**
 * Merge an incoming record update with an existing record, preserving the
 * *derived* recommendation fields from the existing record. Lever recommendation
 * fields and inventory inputs from the incoming record are kept as-is.
 *
 * Used by the review-assessment update procedure: a user may only override
 * recommendation lever fields; derived fields (vCPU, memory, volume layout,
 * pricing, etc.) are recomputed on re-assessment, so any incoming edit to them
 * is discarded to avoid persisting values that would silently be overwritten.
 */
export function mergeRecordPreservingDerivedRecommendations(
  existing: IInventoryRecord,
  incoming: IInventoryRecord,
): IInventoryRecord {
  const merged = { ...incoming };
  for (const field of DERIVED_RECOMMENDATION_FIELD_SET) {
    if (field in existing) {
      (merged as Record<string, unknown>)[field] = (
        existing as Record<string, unknown>
      )[field];
    } else {
      delete (merged as Record<string, unknown>)[field];
    }
  }
  return merged;
}

/**
 * Fields preserved from the existing record by
 * {@link mergeRecordPreservingStatusAndDerivedRecommendations}: assessment
 * status fields plus derived recommendation fields. Lever recommendation fields
 * and inventory inputs from the incoming record are kept.
 */
export const PROTECTED_STATUS_AND_DERIVED_FIELDS: Set<string> = new Set([
  ...ASSESSMENT_STATUS_FIELDS,
  ...DERIVED_RECOMMENDATION_FIELDS,
] as string[]);

/**
 * Merge an incoming record update with an existing record, preserving the
 * assessment *status* fields and the *derived* recommendation fields, while
 * allowing edits to recommendation *lever* fields (and inventory inputs).
 *
 * Used by the review-assessment-issues (specialist) update procedure so a user
 * can correct an out-of-bound recommendation override that caused a sizing
 * failure — without being able to hand-edit status or derived fields, which the
 * assessment recomputes anyway.
 */
export function mergeRecordPreservingStatusAndDerivedRecommendations(
  existing: IInventoryRecord,
  incoming: IInventoryRecord,
): IInventoryRecord {
  const merged = { ...incoming };
  for (const field of PROTECTED_STATUS_AND_DERIVED_FIELDS) {
    if (field in existing) {
      (merged as Record<string, unknown>)[field] = (
        existing as Record<string, unknown>
      )[field];
    } else {
      delete (merged as Record<string, unknown>)[field];
    }
  }
  return merged;
}

// ─── CSV field metadata ──────────────────────────────────────────────────────

export type CsvFieldType =
  | 'string'
  | 'boolean'
  | 'integer'
  | 'float'
  | 'percentage'
  | 'list';

export interface CsvFieldDef {
  fieldName: keyof IInventoryRecord;
  type: CsvFieldType;
  optional: boolean;
}

/**
 * Mapping from CSV "Field Name" column to internal field name + type info.
 * Order matches the CSV specification.
 */
export const CSV_FIELD_DEFS: Record<string, CsvFieldDef> = {
  dbIdentifier: { fieldName: 'dbIdentifier', type: 'string', optional: false },
  clusterName: { fieldName: 'clusterName', type: 'string', optional: false },
  sourceHost: { fieldName: 'sourceHost', type: 'string', optional: true },
  sourcePort: { fieldName: 'sourcePort', type: 'integer', optional: true },
  cdbName: { fieldName: 'cdbName', type: 'string', optional: true },
  sourceServiceName: {
    fieldName: 'sourceServiceName',
    type: 'string',
    optional: true,
  },
  sourceEngine: { fieldName: 'sourceEngine', type: 'string', optional: true },
  migrationSchemas: {
    fieldName: 'migrationSchemas',
    type: 'list',
    optional: true,
  },
  dbEngineVersion: {
    fieldName: 'dbEngineVersion',
    type: 'string',
    optional: false,
  },
  dbEngineEdition: {
    fieldName: 'dbEngineEdition',
    type: 'string',
    optional: false,
  },
  nodeCount: { fieldName: 'nodeCount', type: 'integer', optional: false },
  pdbCount: { fieldName: 'pdbCount', type: 'integer', optional: false },
  sgaPgaTotalGb: { fieldName: 'sgaPgaTotalGb', type: 'float', optional: false },
  storageAllocatedGb: {
    fieldName: 'storageAllocatedGb',
    type: 'float',
    optional: false,
  },
  storageUsedGb: { fieldName: 'storageUsedGb', type: 'float', optional: false },
  tableCount: { fieldName: 'tableCount', type: 'integer', optional: false },
  viewCount: { fieldName: 'viewCount', type: 'integer', optional: false },
  indexCount: { fieldName: 'indexCount', type: 'integer', optional: false },
  storedProcCount: {
    fieldName: 'storedProcCount',
    type: 'integer',
    optional: false,
  },
  functionCount: {
    fieldName: 'functionCount',
    type: 'integer',
    optional: false,
  },
  triggerCount: { fieldName: 'triggerCount', type: 'integer', optional: false },
  tablesWithoutPk: {
    fieldName: 'tablesWithoutPk',
    type: 'integer',
    optional: false,
  },
  tablesWithoutPkTables: {
    fieldName: 'tablesWithoutPkTables',
    type: 'list',
    optional: true,
  },
  tablesWithoutKeyCount: {
    fieldName: 'tablesWithoutKeyCount',
    type: 'integer',
    optional: true,
  },
  tablesWithoutKey: {
    fieldName: 'tablesWithoutKey',
    type: 'list',
    optional: true,
  },
  dmsUnsupportedTypeTableCount: {
    fieldName: 'dmsUnsupportedTypeTableCount',
    type: 'integer',
    optional: true,
  },
  dmsUnsupportedTypeTables: {
    fieldName: 'dmsUnsupportedTypeTables',
    type: 'list',
    optional: true,
  },
  featureUsage: { fieldName: 'featureUsage', type: 'list', optional: false },
  dbLinkCount: { fieldName: 'dbLinkCount', type: 'integer', optional: false },
  saPrivilegeCount: {
    fieldName: 'saPrivilegeCount',
    type: 'integer',
    optional: false,
  },
  jobCount: { fieldName: 'jobCount', type: 'integer', optional: false },
  biComponents: { fieldName: 'biComponents', type: 'list', optional: false },
  haSetup: { fieldName: 'haSetup', type: 'string', optional: false },
  eeFeatureUsage: {
    fieldName: 'eeFeatureUsage',
    type: 'list',
    optional: false,
  },
  clusterVcpuCount: {
    fieldName: 'clusterVcpuCount',
    type: 'integer',
    optional: false,
  },
  clusterTotalMemoryGb: {
    fieldName: 'clusterTotalMemoryGb',
    type: 'integer',
    optional: false,
  },
  clusterFreeMemoryGb: {
    fieldName: 'clusterFreeMemoryGb',
    type: 'integer',
    optional: false,
  },
  clusterTotalStorageGb: {
    fieldName: 'clusterTotalStorageGb',
    type: 'integer',
    optional: false,
  },
  clusterCpuAvgP99: {
    fieldName: 'clusterCpuAvgP99',
    type: 'percentage',
    optional: false,
  },
  clusterCpuMaxP90: {
    fieldName: 'clusterCpuMaxP90',
    type: 'percentage',
    optional: false,
  },
  clusterIopsAvgP99: {
    fieldName: 'clusterIopsAvgP99',
    type: 'percentage',
    optional: false,
  },
  clusterIopsMaxP50: {
    fieldName: 'clusterIopsMaxP50',
    type: 'percentage',
    optional: false,
  },
  clusterThroughputAvgP99: {
    fieldName: 'clusterThroughputAvgP99',
    type: 'percentage',
    optional: false,
  },
  clusterThroughputMaxP50: {
    fieldName: 'clusterThroughputMaxP50',
    type: 'percentage',
    optional: false,
  },
  clusterNetThroughputAvg: {
    fieldName: 'clusterNetThroughputAvg',
    type: 'float',
    optional: false,
  },
  clusterNetThroughputMax: {
    fieldName: 'clusterNetThroughputMax',
    type: 'float',
    optional: false,
  },
  dbCpuAvgP99: { fieldName: 'dbCpuAvgP99', type: 'percentage', optional: true },
  dbCpuMaxP90: { fieldName: 'dbCpuMaxP90', type: 'percentage', optional: true },
  dbIopsAvgP99: {
    fieldName: 'dbIopsAvgP99',
    type: 'percentage',
    optional: true,
  },
  dbIopsMaxP50: {
    fieldName: 'dbIopsMaxP50',
    type: 'percentage',
    optional: true,
  },
  dbThroughputAvgP99: {
    fieldName: 'dbThroughputAvgP99',
    type: 'percentage',
    optional: true,
  },
  dbThroughputMaxP50: {
    fieldName: 'dbThroughputMaxP50',
    type: 'percentage',
    optional: true,
  },
  dbRedoRateAvgP99: {
    fieldName: 'dbRedoRateAvgP99',
    type: 'percentage',
    optional: false,
  },
  dbRedoRateMaxP50: {
    fieldName: 'dbRedoRateMaxP50',
    type: 'percentage',
    optional: false,
  },
  // Questionnaires
  isIsvCotsApplication: {
    fieldName: 'isIsvCotsApplication',
    type: 'boolean',
    optional: true,
  },
  isCompatibleWithMinimumVersion: {
    fieldName: 'isCompatibleWithMinimumVersion',
    type: 'boolean',
    optional: true,
  },
  isCOTSApplicationCompatibleWithMinimumSupportedVersion: {
    fieldName: 'isCOTSApplicationCompatibleWithMinimumSupportedVersion',
    type: 'boolean',
    optional: true,
  },
  osLevelAccessRequired: {
    fieldName: 'osLevelAccessRequired',
    type: 'boolean',
    optional: true,
  },
  systemAccessRequired: {
    fieldName: 'systemAccessRequired',
    type: 'boolean',
    optional: true,
  },
  preferLicenseIncluded: {
    fieldName: 'preferLicenseIncluded',
    type: 'boolean',
    optional: true,
  },
  optimiseForLicense: {
    fieldName: 'optimiseForLicense',
    type: 'boolean',
    optional: true,
  },
  isReadReplicaRequired: {
    fieldName: 'isReadReplicaRequired',
    type: 'boolean',
    optional: true,
  },
  readReplicaCount: {
    fieldName: 'readReplicaCount',
    type: 'integer',
    optional: true,
  },
  preferEnterpriseEdition: {
    fieldName: 'preferEnterpriseEdition',
    type: 'boolean',
    optional: true,
  },
  minimalCutoverDowntimeRequired: {
    fieldName: 'minimalCutoverDowntimeRequired',
    type: 'boolean',
    optional: true,
  },
  preferGoldenGate: {
    fieldName: 'preferGoldenGate',
    type: 'boolean',
    optional: true,
  },
  racRequired: {
    fieldName: 'racRequired',
    type: 'boolean',
    optional: true,
  },
  requireMultiAZ: {
    fieldName: 'requireMultiAZ',
    type: 'boolean',
    optional: true,
  },
  targetAWSRegion: {
    fieldName: 'targetAWSRegion',
    type: 'string',
    optional: false,
  },
  targetVpcCidr: {
    fieldName: 'targetVpcCidr',
    type: 'string',
    optional: true,
  },
  Environment: {
    fieldName: 'environment',
    type: 'string',
    optional: true,
  },
};

/**
 * Required CSV headers (Field Name values that are not optional).
 */
export const REQUIRED_CSV_HEADERS: string[] = Object.entries(CSV_FIELD_DEFS)
  .filter(([, def]) => !def.optional)
  .map(([header]) => header);

/**
 * All recognised CSV headers.
 */
export const ALL_CSV_HEADERS: string[] = Object.keys(CSV_FIELD_DEFS);
