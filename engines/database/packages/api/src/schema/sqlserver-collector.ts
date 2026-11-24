/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { z } from 'zod';

// ─── Credentials ───────────────────────────────────────────────────────────────

export const CredentialsSchema = z.object({
  username: z.string().min(1).describe('SQL Server login username'),
  password: z.string().min(1).describe('SQL Server login password'),
});

export type ICredentials = z.TypeOf<typeof CredentialsSchema>;

// ─── Connection Config (stored on disk, never contains password) ───────────────

export const SqlServerConnectionConfigSchema = z.object({
  id: z.string().uuid().describe('Unique connection identifier'),
  name: z.string().min(1).describe('Human-readable connection name'),
  host: z.string().min(1).describe('SQL Server host address'),
  port: z.number().int().min(1).max(65535).describe('SQL Server TCP port'),
  instanceName: z
    .string()
    .optional()
    .describe('Named instance (empty for the default instance)'),
  username: z.string().min(1).describe('SQL Server login username'),
  encrypt: z
    .boolean()
    .describe('Whether to encrypt the connection (sqlcmd -N)'),
  trustServerCertificate: z
    .boolean()
    .describe('Whether to trust the server certificate (sqlcmd -C)'),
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

export type ISqlServerConnectionConfig = z.TypeOf<
  typeof SqlServerConnectionConfigSchema
>;

// ─── Create Connection Input ───────────────────────────────────────────────────

export const CreateConnectionInputSchema = z.object({
  name: z.string().min(1).describe('Human-readable connection name'),
  host: z.string().min(1).describe('SQL Server host address'),
  port: z
    .number()
    .int()
    .min(1)
    .max(65535)
    .default(1433)
    .describe('SQL Server TCP port'),
  instanceName: z
    .string()
    .optional()
    .describe('Named instance (empty for the default instance)'),
  username: z.string().min(1).describe('SQL Server login username'),
  password: z.string().min(1).describe('SQL Server login password'),
  encrypt: z
    .boolean()
    .default(true)
    .describe('Whether to encrypt the connection (sqlcmd -N)'),
  trustServerCertificate: z
    .boolean()
    .default(true)
    .describe('Whether to trust the server certificate (sqlcmd -C)'),
});

export type ICreateConnectionInput = z.TypeOf<
  typeof CreateConnectionInputSchema
>;

// ─── Update Connection Input ───────────────────────────────────────────────────

export const UpdateConnectionInputSchema = z.object({
  id: z.string().uuid().describe('Connection ID to update'),
  name: z.string().min(1).optional().describe('Human-readable connection name'),
  host: z.string().min(1).optional().describe('SQL Server host address'),
  port: z
    .number()
    .int()
    .min(1)
    .max(65535)
    .optional()
    .describe('SQL Server TCP port'),
  instanceName: z.string().optional().describe('Named instance'),
  username: z.string().min(1).optional().describe('SQL Server login username'),
  password: z.string().min(1).optional().describe('SQL Server login password'),
  encrypt: z.boolean().optional().describe('Whether to encrypt the connection'),
  trustServerCertificate: z
    .boolean()
    .optional()
    .describe('Whether to trust the server certificate'),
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

// ─── Generate User Script Input ───────────────────────────────────────────────

export const GenerateUserScriptInputSchema = z.object({
  username: z
    .string()
    .min(1)
    .default('mat_collector')
    .describe('SQL Server login to create'),
  password: z.string().min(1).describe('Password for the new login'),
});

export type IGenerateUserScriptInput = z.TypeOf<
  typeof GenerateUserScriptInputSchema
>;

// ─── Provision User Input ─────────────────────────────────────────────────────

export const ProvisionUserInputSchema = z.object({
  adminUsername: z
    .string()
    .min(1)
    .describe('Administrator login for execution (e.g. sa)'),
  adminPassword: z.string().min(1).describe('Administrator password'),
  host: z.string().min(1).describe('SQL Server host address'),
  port: z
    .number()
    .int()
    .min(1)
    .max(65535)
    .default(1433)
    .describe('SQL Server TCP port'),
  instanceName: z.string().optional().describe('Named instance'),
  encrypt: z.boolean().default(true).describe('Encrypt the connection'),
  trustServerCertificate: z
    .boolean()
    .default(true)
    .describe('Trust the server certificate'),
  newUsername: z
    .string()
    .min(1)
    .default('mat_collector')
    .describe('Login to create'),
  newPassword: z.string().min(1).describe('Password for the new login'),
});

export type IProvisionUserInput = z.TypeOf<typeof ProvisionUserInputSchema>;

// ─── Provision Result ─────────────────────────────────────────────────────────

export const ProvisionResultSchema = z.object({
  success: z.boolean().describe('Whether provisioning succeeded'),
  username: z.string().describe('The provisioned login'),
  errors: z
    .array(
      z.object({
        code: z.string().describe('SQL Server error code'),
        message: z.string().describe('Error message text'),
        statement: z.string().optional().describe('SQL statement that failed'),
      }),
    )
    .describe('Errors encountered during provisioning'),
});

export type IProvisionResult = z.TypeOf<typeof ProvisionResultSchema>;

// ─── Database Info ──────────────────────────────────────────────────────────────

export const DatabaseInfoSchema = z.object({
  name: z.string().describe('Database name'),
  state: z.string().describe('Database state (e.g. ONLINE)'),
  sizeMb: z.number().describe('Database size in MB'),
});

export type IDatabaseInfo = z.TypeOf<typeof DatabaseInfoSchema>;

// ─── Environment Info ─────────────────────────────────────────────────────────

export const EnvironmentInfoSchema = z.object({
  version: z.string().describe('SQL Server product version string'),
  productLevel: z.string().describe('Product level (e.g. RTM, SP1)'),
  edition: z.string().describe('SQL Server edition'),
  engineEdition: z
    .number()
    .int()
    .describe('Engine edition code from SERVERPROPERTY'),
  instanceName: z.string().describe('Instance name'),
  hostName: z.string().describe('Server host name'),
  isClustered: z.boolean().describe('Whether this is an FCI (clustered)'),
  isHadrEnabled: z
    .boolean()
    .describe('Whether Always On Availability Groups is enabled'),
  databaseCount: z.number().int().min(0).describe('Number of user databases'),
  databases: z
    .array(DatabaseInfoSchema)
    .describe('List of databases discovered on the instance'),
});

export type IEnvironmentInfo = z.TypeOf<typeof EnvironmentInfoSchema>;

// ─── Permission Entry ─────────────────────────────────────────────────────────

export const PermissionEntrySchema = z.object({
  view: z.string().describe('View, DMV, or permission name'),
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
    .describe('Current target being collected (e.g. database name)'),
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
