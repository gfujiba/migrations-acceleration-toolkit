/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { z } from 'zod';
import {
  EditedInventoryRecordSchema,
  InventoryRecordSchema,
} from './inventory.js';
import { SourceEngineSchema } from './source-engine.js';
import {
  TaskEnvelopeSchema,
  TaskTokenInputSchema,
  UserTaskStateSchema,
} from './task.js';

/**
 * Schema for the discovery user task input.
 * Per MAT spec, user tasks receive input, token, callback, activityId, and migrationId in the request body.
 * The activityId scopes inventory records to the specific BPMN activity that invoked the task,
 * so multiple discovery activities within the same migration don't overwrite each other.
 */
export const DiscoveryInputSchema = TaskEnvelopeSchema.extend({
  input: z.object({
    sourceEngine: SourceEngineSchema.optional().describe(
      'Source database engine for the workflow that invoked this task (oracle or sqlserver). Passed as a BPMN input parameter so the discovery UI shows the correct columns/tabs and inventory template before any data is uploaded.',
    ),
  }),
  activityId: z
    .string()
    .describe(
      'BPMN activity id that invoked this task (e.g. Activity_xyz); used to scope inventory records',
    ),
});

export type IDiscoveryInput = z.TypeOf<typeof DiscoveryInputSchema>;

/**
 * Schema for the discovery user task output (sent to callback).
 */
export const DiscoveryOutputSchema = z.object({
  inventoryRevisionId: z
    .string()
    .uuid()
    .describe('The submitted inventory revision ID'),
});

export type IDiscoveryOutput = z.TypeOf<typeof DiscoveryOutputSchema>;

/**
 * Stored state for a discovery task.
 */
export const DiscoveryTaskStateSchema = UserTaskStateSchema.extend({
  activityId: z.string().optional(),
  currentRevisionId: z.string().optional(),
  submittedRevisionId: z.string().optional(),
  sourceEngine: SourceEngineSchema.optional().describe(
    'Source database engine of the invoking workflow (oracle or sqlserver), if known. Drives the per-workflow inventory columns/tabs and template downloads.',
  ),
});

export type IDiscoveryTaskState = z.TypeOf<typeof DiscoveryTaskStateSchema>;

/**
 * Schema for uploading inventory CSV data.
 */
export const UploadInventoryCsvInputSchema = TaskTokenInputSchema.extend({
  csvContent: z.string().describe('CSV file content as string'),
  fileName: z.string().describe('Original file name'),
  comment: z.string().min(1).describe('Mandatory upload comment'),
  mode: z
    .enum(['replace', 'merge'])
    .default('replace')
    .describe(
      'replace: the file is the whole inventory (a manual upload). merge: add the databases in the file and update those already there by Database Identifier, keeping the rest (a data collector import).',
    ),
});

/**
 * Schema for inventory data response.
 *
 * `activityId` scopes a revision to the BPMN activity that produced it —
 * multiple activities can contribute disjoint records to the same migration's
 * inventory, and their latest revisions are unioned on read.
 */
export const InventoryDataSchema = z.object({
  migrationId: z.string(),
  revisionId: z.string(),
  activityId: z.string().optional(),
  records: z.array(InventoryRecordSchema),
  fileName: z.string().optional(),
  uploadedAt: z.string().optional(),
});

export type IInventoryData = z.TypeOf<typeof InventoryDataSchema>;

/**
 * Schema for updating a single inventory record.
 */
export const UpdateInventoryRecordInputSchema = TaskTokenInputSchema.extend({
  recordIndex: z
    .number()
    .int()
    .min(0)
    .describe('Index of the record to update'),
  record: EditedInventoryRecordSchema.describe('Updated record data'),
  comment: z.string().min(1).describe('Mandatory edit comment'),
  resolvedField: z
    .string()
    .optional()
    .describe(
      'When set, forces a revision history entry for this field even if the value is unchanged (used for conflict resolution)',
    ),
});

/**
 * Schema for submit response.
 */
export const SubmitInventoryOutputSchema = z.object({
  status: z.string(),
  inventoryRevisionId: z.string(),
});

/**
 * Schema for requesting a downloadable inventory template or its field
 * description, per source engine.
 */
export const GetInventoryTemplateInputSchema = z.object({
  engine: SourceEngineSchema.describe(
    'Source database engine the template is for (oracle or sqlserver)',
  ),
});

/**
 * Schema for a downloadable CSV artifact (blank template or field description).
 */
export const InventoryTemplateOutputSchema = z.object({
  fileName: z.string().describe('Suggested download file name'),
  content: z.string().describe('CSV file content'),
});

/**
 * Schema for per-field documentation used by the inventory table tooltips.
 * `purposes` maps internal field name to the same purpose text shown in the
 * downloadable field-description file.
 */
export const InventoryFieldDocsOutputSchema = z.object({
  purposes: z.record(z.string(), z.string()),
});
