/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { z } from 'zod';
import type { IInventoryRecord } from './inventory.js';

// ─── Revision History Schemas ────────────────────────────────────────────────

export const EditSourceSchema = z.enum([
  'manual',
  'file_upload',
  'collector_import',
  'assessment',
]);
export type EditSource = z.TypeOf<typeof EditSourceSchema>;

export const FieldChangeEntrySchema = z.object({
  fieldKey: z.string(),
  previousValue: z.unknown(),
  newValue: z.unknown(),
});
export type IFieldChangeEntry = z.TypeOf<typeof FieldChangeEntrySchema>;

export const RecordChangeEntrySchema = z.object({
  recordIndex: z.number().int().min(0),
  dbIdentifier: z.string(),
  changes: z.array(FieldChangeEntrySchema),
});
export type IRecordChangeEntry = z.TypeOf<typeof RecordChangeEntrySchema>;

export const RevisionMetadataSchema = z.object({
  revisionId: z.string().uuid(),
  timestamp: z.string().datetime(),
  editSource: EditSourceSchema,
  comment: z.string().min(1),
  recordChanges: z.array(RecordChangeEntrySchema),
  activityId: z.string().optional(),
});
export type IRevisionMetadata = z.TypeOf<typeof RevisionMetadataSchema>;

export const RevisionHistorySchema = z.object({
  migrationId: z.string().uuid(),
  entries: z.array(RevisionMetadataSchema),
});
export type IRevisionHistory = z.TypeOf<typeof RevisionHistorySchema>;

// ─── Diff Utility ────────────────────────────────────────────────────────────

/**
 * Compare two IInventoryRecord objects and return an array of field changes.
 * Uses JSON.stringify for deep equality comparison of field values.
 */
export function computeFieldDiff(
  previous: IInventoryRecord,
  current: IInventoryRecord,
): IFieldChangeEntry[] {
  const allKeys = new Set([...Object.keys(previous), ...Object.keys(current)]);
  const changes: IFieldChangeEntry[] = [];
  for (const key of allKeys) {
    const prev = (previous as Record<string, unknown>)[key];
    const curr = (current as Record<string, unknown>)[key];
    if (JSON.stringify(prev) !== JSON.stringify(curr)) {
      changes.push({ fieldKey: key, previousValue: prev, newValue: curr });
    }
  }
  return changes;
}
