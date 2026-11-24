/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { z } from 'zod';

// ─── Credentials ───────────────────────────────────────────────────────────────

export const CredentialsSchema = z.object({
  username: z.string().min(1).describe('Oracle database username'),
  password: z.string().min(1).describe('Oracle database password'),
});

export type ICredentials = z.TypeOf<typeof CredentialsSchema>;

// ─── Connection Config (stored on disk, never contains password) ───────────────

export const OracleConnectionConfigSchema = z.object({
  id: z.string().uuid().describe('Unique connection identifier'),
  name: z.string().min(1).describe('Human-readable connection name'),
  host: z.string().min(1).describe('Oracle host address'),
  port: z.number().int().min(1).max(65535).describe('Oracle listener port'),
  connectType: z
    .enum(['SID', 'SERVICE_NAME'])
    .describe('Oracle connect descriptor type'),
  connectValue: z.string().min(1).describe('SID or service name value'),
  username: z.string().min(1).describe('Oracle database username'),
  oracleVersion: z.enum(['11g', '12c+']).describe('Oracle version category'),
  skipPdbDiscovery: z.boolean().describe('Whether to skip PDB discovery'),
  createdAt: z.string().datetime().describe('ISO 8601 creation timestamp'),
  updatedAt: z.string().datetime().describe('ISO 8601 last-update timestamp'),
  lastTestStatus: z
    .enum(['success', 'failure'])
    .optional()
    .describe('Result of the last connection test'),
  lastTestAt: z
    .string()
    .datetime()
    .optional()
    .describe('ISO 8601 timestamp of the last connection test'),
  lastTestError: z
    .string()
    .optional()
    .describe('Error message from the last failed connection test'),
});

export type IOracleConnectionConfig = z.TypeOf<
  typeof OracleConnectionConfigSchema
>;

// ─── Create Connection Input ───────────────────────────────────────────────────

export const CreateConnectionInputSchema = z.object({
  name: z.string().min(1).describe('Human-readable connection name'),
  host: z.string().min(1).describe('Oracle host address'),
  port: z
    .number()
    .int()
    .min(1)
    .max(65535)
    .default(1521)
    .describe('Oracle listener port'),
  connectType: z
    .enum(['SID', 'SERVICE_NAME'])
    .describe('Oracle connect descriptor type'),
  connectValue: z.string().min(1).describe('SID or service name value'),
  username: z.string().min(1).describe('Oracle database username'),
  password: z.string().min(1).describe('Oracle database password'),
  oracleVersion: z
    .enum(['11g', '12c+'])
    .default('12c+')
    .describe('Oracle version category'),
  skipPdbDiscovery: z
    .boolean()
    .default(false)
    .describe('Whether to skip PDB discovery'),
});

export type ICreateConnectionInput = z.TypeOf<
  typeof CreateConnectionInputSchema
>;

// ─── Update Connection Input ───────────────────────────────────────────────────

export const UpdateConnectionInputSchema = z.object({
  id: z.string().uuid().describe('Connection ID to update'),
  name: z.string().min(1).optional().describe('Human-readable connection name'),
  host: z.string().min(1).optional().describe('Oracle host address'),
  port: z
    .number()
    .int()
    .min(1)
    .max(65535)
    .optional()
    .describe('Oracle listener port'),
  connectType: z
    .enum(['SID', 'SERVICE_NAME'])
    .optional()
    .describe('Oracle connect descriptor type'),
  connectValue: z
    .string()
    .min(1)
    .optional()
    .describe('SID or service name value'),
  username: z.string().min(1).optional().describe('Oracle database username'),
  password: z.string().min(1).optional().describe('Oracle database password'),
  oracleVersion: z
    .enum(['11g', '12c+'])
    .optional()
    .describe('Oracle version category'),
  skipPdbDiscovery: z
    .boolean()
    .optional()
    .describe('Whether to skip PDB discovery'),
  lastTestStatus: z
    .enum(['success', 'failure'])
    .optional()
    .describe('Result of the last connection test'),
  lastTestAt: z
    .string()
    .datetime()
    .optional()
    .describe('ISO 8601 timestamp of the last connection test'),
  lastTestError: z
    .string()
    .optional()
    .describe('Error message from the last failed connection test'),
});

export type IUpdateConnectionInput = z.TypeOf<
  typeof UpdateConnectionInputSchema
>;

// ─── Test Connection Input ─────────────────────────────────────────────────────

export const TestConnectionInputSchema = z.object({
  id: z.string().uuid().describe('Connection ID to test'),
});

export type ITestConnectionInput = z.TypeOf<typeof TestConnectionInputSchema>;

// ─── User Scope ──────────────────────────────────────────────────────────────

export const UserScopeSchema = z
  .enum(['pdb', 'cdb'])
  .default('pdb')
  .describe('Whether to create a PDB local user or a CDB common user');

export type IUserScope = z.TypeOf<typeof UserScopeSchema>;

// ─── Generate User Script Input ───────────────────────────────────────────────

export const GenerateUserScriptInputSchema = z.object({
  username: z
    .string()
    .min(1)
    .default('mat_collector')
    .describe('Oracle username to create'),
  password: z.string().min(1).describe('Password for the new user'),
  userScope: UserScopeSchema,
  oracleVersion: z
    .enum(['11g', '12c+'])
    .default('12c+')
    .describe('Oracle version category — 11g lacks SET CONTAINER privilege'),
});

export type IGenerateUserScriptInput = z.TypeOf<
  typeof GenerateUserScriptInputSchema
>;

// ─── Provision User Input ─────────────────────────────────────────────────────

export const ProvisionUserInputSchema = z.object({
  dbaUsername: z.string().min(1).describe('DBA username for execution'),
  dbaPassword: z.string().min(1).describe('DBA password for execution'),
  host: z.string().min(1).describe('Oracle host address'),
  port: z
    .number()
    .int()
    .min(1)
    .max(65535)
    .default(1521)
    .describe('Oracle listener port'),
  connectType: z
    .enum(['SID', 'SERVICE_NAME'])
    .describe('Oracle connect descriptor type'),
  connectValue: z.string().min(1).describe('SID or service name value'),
  newUsername: z
    .string()
    .min(1)
    .default('mat_collector')
    .describe('Username to create'),
  newPassword: z.string().min(1).describe('Password for the new user'),
  userScope: UserScopeSchema,
  oracleVersion: z
    .enum(['11g', '12c+'])
    .default('12c+')
    .describe('Oracle version category — 11g lacks SET CONTAINER privilege'),
});

export type IProvisionUserInput = z.TypeOf<typeof ProvisionUserInputSchema>;

// ─── Provision Result ─────────────────────────────────────────────────────────

export const ProvisionResultSchema = z.object({
  success: z.boolean().describe('Whether provisioning succeeded'),
  username: z.string().describe('The provisioned username'),
  errors: z
    .array(
      z.object({
        code: z.string().describe('ORA/SP2 error code'),
        message: z.string().describe('Error message text'),
        statement: z.string().optional().describe('SQL statement that failed'),
      }),
    )
    .describe('Errors encountered during provisioning'),
});

export type IProvisionResult = z.TypeOf<typeof ProvisionResultSchema>;

// ─── PDB Info ─────────────────────────────────────────────────────────────────

export const PdbInfoSchema = z.object({
  name: z.string().describe('PDB name'),
  conId: z.number().int().describe('Container ID'),
  openMode: z.string().describe('PDB open mode (e.g. READ WRITE)'),
});

export type IPdbInfo = z.TypeOf<typeof PdbInfoSchema>;

// ─── Environment Info ─────────────────────────────────────────────────────────

export const EnvironmentInfoSchema = z.object({
  version: z.string().describe('Oracle version string'),
  instanceName: z.string().describe('Instance name'),
  hostName: z.string().describe('Database host name'),
  databaseName: z.string().describe('Database name'),
  isCdb: z.boolean().describe('Whether this is a Container Database'),
  isRac: z.boolean().describe('Whether RAC is enabled'),
  nodeCount: z.number().int().min(1).describe('Number of RAC nodes'),
  hasAwr: z.boolean().describe('Whether AWR/Diagnostics Pack is available'),
  awrRetentionDays: z
    .number()
    .int()
    .min(0)
    .nullable()
    .describe('AWR retention in days, null if unavailable'),
  pdbs: z.array(PdbInfoSchema).describe('List of PDBs (empty for non-CDB)'),
});

export type IEnvironmentInfo = z.TypeOf<typeof EnvironmentInfoSchema>;

// ─── Permission Entry ─────────────────────────────────────────────────────────

export const PermissionEntrySchema = z.object({
  view: z.string().describe('View or table name'),
  purpose: z.string().describe('Why this permission is needed'),
  required: z.boolean().describe('Whether this permission is required'),
  granted: z.boolean().describe('Whether access was confirmed'),
});

export type IPermissionEntry = z.TypeOf<typeof PermissionEntrySchema>;

// ─── Check Permissions Input ──────────────────────────────────────────────────

export const CheckPermissionsInputSchema = z.object({
  connectionId: z.string().uuid().describe('Connection ID to check'),
});

export type ICheckPermissionsInput = z.TypeOf<
  typeof CheckPermissionsInputSchema
>;

// ─── Check Permissions Output ─────────────────────────────────────────────────

export const CheckPermissionsOutputSchema = z.object({
  environment: EnvironmentInfoSchema.describe(
    'Discovered environment information',
  ),
  permissions: z
    .array(PermissionEntrySchema)
    .describe('Permission check results'),
  allRequiredGranted: z
    .boolean()
    .describe('Whether all required permissions are granted'),
  missingGrants: z
    .array(z.string())
    .describe('GRANT statements for missing permissions'),
});

export type ICheckPermissionsOutput = z.TypeOf<
  typeof CheckPermissionsOutputSchema
>;

// ─── Start Collection Input ───────────────────────────────────────────────────

export const StartCollectionInputSchema = z.object({
  token: z.string().min(1).describe('Unique token identifying this task'),
  callback: z.string().url().describe('URL to POST completion/failure status'),
  migrationId: z
    .string()
    .min(1)
    .describe('Migration this collection belongs to'),
  connectionIds: z
    .array(z.string().uuid())
    .min(1)
    .describe('Connection IDs to collect from'),
});

export type IStartCollectionInput = z.TypeOf<typeof StartCollectionInputSchema>;

// ─── Collection Connection State ──────────────────────────────────────────────

export const CollectionConnectionStateSchema = z.object({
  connectionId: z.string().uuid().describe('Connection identifier'),
  connectionName: z.string().describe('Human-readable connection name'),
  status: z
    .enum(['pending', 'running', 'completed', 'failed'])
    .describe('Per-connection collection status'),
  currentPhase: z
    .string()
    .describe('Current execution phase (e.g. preflight, connection_test)'),
  currentTarget: z
    .string()
    .describe('Current target being collected (e.g. PDB name)'),
  errors: z
    .array(
      z.object({
        code: z.string().describe('Error code'),
        message: z.string().describe('Error message'),
      }),
    )
    .describe('Errors encountered for this connection'),
});

export type ICollectionConnectionState = z.TypeOf<
  typeof CollectionConnectionStateSchema
>;

// ─── Collection Task State ────────────────────────────────────────────────────

export const CollectionTaskStateSchema = z.object({
  token: z.string().describe('Task token'),
  migrationId: z.string().describe('Migration identifier'),
  status: z
    .enum(['pending', 'running', 'completed', 'partial', 'failed'])
    .describe(
      'Overall task status. partial: some connections completed and some failed; the CSV holds the completed ones.',
    ),
  progress: z.number().min(0).max(100).describe('Overall progress percentage'),
  connections: z
    .array(CollectionConnectionStateSchema)
    .describe('Per-connection states'),
  csvFilePath: z
    .string()
    .nullable()
    .describe('Path to final merged CSV, set on completion'),
  startedAt: z.string().datetime().describe('ISO 8601 task start timestamp'),
  completedAt: z
    .string()
    .datetime()
    .nullable()
    .describe('ISO 8601 task completion timestamp'),
});

export type ICollectionTaskState = z.TypeOf<typeof CollectionTaskStateSchema>;

// ─── Collection Progress Input ────────────────────────────────────────────────

export const CollectionProgressInputSchema = z.object({
  token: z.string().min(1).describe('Task token to subscribe to'),
});

export type ICollectionProgressInput = z.TypeOf<
  typeof CollectionProgressInputSchema
>;

// ─── Collection Progress Update ───────────────────────────────────────────────

export const CollectionProgressUpdateSchema = z.object({
  status: z
    .enum(['pending', 'running', 'completed', 'partial', 'failed'])
    .describe('Current task status'),
  progress: z.number().min(0).max(100).describe('Overall progress percentage'),
  connections: z
    .array(CollectionConnectionStateSchema)
    .describe('Per-connection states'),
});

export type ICollectionProgressUpdate = z.TypeOf<
  typeof CollectionProgressUpdateSchema
>;

// ─── Get Collection State Input ───────────────────────────────────────────────

export const GetCollectionStateInputSchema = z.object({
  token: z.string().min(1).describe('Task token to query'),
});

export type IGetCollectionStateInput = z.TypeOf<
  typeof GetCollectionStateInputSchema
>;
