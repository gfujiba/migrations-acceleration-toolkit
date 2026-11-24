/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Shared utility functions for revision history in the frontend pilet.
 */

import type {
  IRevisionHistory,
  IRevisionMetadata,
  EditSource,
  IFieldChangeEntry,
} from '@mat/engine-database-api';

/**
 * Filter revision history entries to only those containing a change
 * for the given `fieldKey` and `recordIndex`.
 * If `dbIdentifier` is provided, it is used for matching instead of `recordIndex`.
 *
 * Returns matching `IRevisionMetadata` entries in their original order.
 */
export function filterFieldHistory(
  history: IRevisionHistory,
  recordIndex: number,
  fieldKey: string,
  dbIdentifier?: string,
): IRevisionMetadata[] {
  return history.entries.filter((entry) =>
    entry.recordChanges.some(
      (rc) =>
        (dbIdentifier
          ? rc.dbIdentifier === dbIdentifier
          : rc.recordIndex === recordIndex) &&
        rc.changes.some((c) => c.fieldKey === fieldKey),
    ),
  );
}

/**
 * Get the human-readable label for an edit source.
 */
export function getEditSourceLabel(source: EditSource): string {
  switch (source) {
    case 'manual':
      return 'Manual edit';
    case 'assessment':
      return 'Assessment results';
    case 'file_upload':
      return 'File upload';
    case 'collector_import':
      return 'Data collector import';
    default:
      return String(source);
  }
}

/**
 * Format a single history entry for display, including the field-specific
 * change for the given recordIndex and fieldKey.
 *
 * Returns a display string containing: source label, comment, previous value,
 * new value, and timestamp.
 */
export function formatHistoryEntry(
  entry: IRevisionMetadata,
  recordIndex: number,
  fieldKey: string,
): string {
  const sourceLabel = getEditSourceLabel(entry.editSource);
  const change = findFieldChange(entry, recordIndex, fieldKey);
  const prevStr = change ? String(change.previousValue ?? '') : '';
  const newStr = change ? String(change.newValue ?? '') : '';
  return `${sourceLabel} — ${entry.comment} | ${prevStr} → ${newStr} | ${entry.timestamp}`;
}

/**
 * Check whether any revision entry with `editSource === 'manual'` contains
 * a change for the given `fieldKey` and `recordIndex`.
 *
 * Returns `true` iff at least one such manual-edit entry exists.
 */
export function hasManualEdit(
  history: IRevisionHistory,
  recordIndex: number,
  fieldKey: string,
  dbIdentifier?: string,
): boolean {
  return history.entries.some(
    (entry) =>
      entry.editSource === 'manual' &&
      entry.recordChanges.some(
        (rc) =>
          (dbIdentifier
            ? rc.dbIdentifier === dbIdentifier
            : rc.recordIndex === recordIndex) &&
          rc.changes.some((c) => c.fieldKey === fieldKey),
      ),
  );
}

/**
 * Check whether a field has been changed by more than one non-manual revision
 * (file_upload or assessment) but has NOT been manually edited.
 * This indicates the value was overwritten by a subsequent upload/assessment.
 */
export function hasMultipleNonManualEdits(
  history: IRevisionHistory,
  recordIndex: number,
  fieldKey: string,
  dbIdentifier?: string,
): boolean {
  const nonManualCount = history.entries.filter(
    (entry) =>
      entry.editSource !== 'manual' &&
      entry.recordChanges.some(
        (rc) =>
          (dbIdentifier
            ? rc.dbIdentifier === dbIdentifier
            : rc.recordIndex === recordIndex) &&
          rc.changes.some((c) => c.fieldKey === fieldKey),
      ),
  ).length;
  return nonManualCount > 1;
}

/**
 * Check whether a manual edit for this field was later overridden by a
 * file_upload or assessment revision. Returns true when the most recent
 * non-manual entry that touches this field comes AFTER the most recent
 * manual entry.
 */
export function isManualEditOverridden(
  history: IRevisionHistory,
  recordIndex: number,
  fieldKey: string,
  dbIdentifier?: string,
): boolean {
  const matchesRecord = (rc: { recordIndex: number; dbIdentifier: string }) =>
    dbIdentifier
      ? rc.dbIdentifier === dbIdentifier
      : rc.recordIndex === recordIndex;

  let lastManualIdx = -1;
  let lastNonManualIdx = -1;

  for (let i = 0; i < history.entries.length; i++) {
    const entry = history.entries[i];
    const touchesField = entry.recordChanges.some(
      (rc) =>
        matchesRecord(rc) && rc.changes.some((c) => c.fieldKey === fieldKey),
    );
    if (!touchesField) continue;
    if (entry.editSource === 'manual') {
      lastManualIdx = i;
    } else {
      lastNonManualIdx = i;
    }
  }

  // Manual edit exists AND a non-manual edit came after it
  return lastManualIdx >= 0 && lastNonManualIdx > lastManualIdx;
}

/**
 * Find the specific FieldChangeEntry for a given recordIndex and fieldKey
 * within a RevisionMetadata entry.
 */
function findFieldChange(
  entry: IRevisionMetadata,
  recordIndex: number,
  fieldKey: string,
): IFieldChangeEntry | undefined {
  for (const rc of entry.recordChanges) {
    if (rc.recordIndex === recordIndex) {
      const change = rc.changes.find((c) => c.fieldKey === fieldKey);
      if (change) return change;
    }
  }
  return undefined;
}

function findFieldChangeByIdentifier(
  entry: IRevisionMetadata,
  recordIndex: number,
  fieldKey: string,
  dbIdentifier?: string,
): IFieldChangeEntry | undefined {
  for (const rc of entry.recordChanges) {
    const matches = dbIdentifier
      ? rc.dbIdentifier === dbIdentifier
      : rc.recordIndex === recordIndex;
    if (matches) {
      const change = rc.changes.find((c) => c.fieldKey === fieldKey);
      if (change) return change;
    }
  }
  return undefined;
}

/**
 * For a conflicted field (manual edit overridden by upload), extract:
 * - manualValue: the newValue from the last manual edit
 * - uploadValue: the newValue from the last non-manual edit (the override)
 * Returns undefined if the field is not in a conflict state.
 */
export function getConflictValues(
  history: IRevisionHistory,
  recordIndex: number,
  fieldKey: string,
  dbIdentifier?: string,
): { manualValue: unknown; uploadValue: unknown } | undefined {
  if (!isManualEditOverridden(history, recordIndex, fieldKey, dbIdentifier)) {
    return undefined;
  }

  const matchesRecord = (rc: { recordIndex: number; dbIdentifier: string }) =>
    dbIdentifier
      ? rc.dbIdentifier === dbIdentifier
      : rc.recordIndex === recordIndex;

  let lastManualEntry: IRevisionMetadata | undefined;
  let lastNonManualEntry: IRevisionMetadata | undefined;

  for (const entry of history.entries) {
    const touchesField = entry.recordChanges.some(
      (rc) =>
        matchesRecord(rc) && rc.changes.some((c) => c.fieldKey === fieldKey),
    );
    if (!touchesField) continue;
    if (entry.editSource === 'manual') {
      lastManualEntry = entry;
    } else {
      lastNonManualEntry = entry;
    }
  }

  if (!lastManualEntry || !lastNonManualEntry) return undefined;

  const manualChange = findFieldChangeByIdentifier(
    lastManualEntry,
    recordIndex,
    fieldKey,
    dbIdentifier,
  );
  const uploadChange = findFieldChangeByIdentifier(
    lastNonManualEntry,
    recordIndex,
    fieldKey,
    dbIdentifier,
  );

  return {
    manualValue: manualChange?.newValue,
    uploadValue: uploadChange?.newValue,
  };
}

/**
 * Whether a record has at least one manually-edited field among the given
 * `fieldKeys` (matched by `dbIdentifier`). Used to decide whether the
 * recommendation-override edit tab should be shown on the specialist page —
 * it must only appear once the user has actually overridden a lever field,
 * never on a first-time assessment.
 */
export function hasManualEditForAnyField(
  history: IRevisionHistory,
  fieldKeys: readonly string[],
  dbIdentifier: string,
): boolean {
  return fieldKeys.some((fieldKey) =>
    hasManualEdit(history, -1, fieldKey, dbIdentifier),
  );
}

/**
 * Find all unresolved conflicts across all records in the revision history.
 * A conflict is a field where a manual edit was overridden by a subsequent
 * non-manual revision. Returns an array of { dbIdentifier, fieldKey } pairs.
 */
export function findUnresolvedConflicts(
  history: IRevisionHistory,
): { dbIdentifier: string; recordIndex: number; fieldKey: string }[] {
  const conflicts: {
    dbIdentifier: string;
    recordIndex: number;
    fieldKey: string;
  }[] = [];

  // Collect all unique (dbIdentifier, recordIndex, fieldKey) combinations
  // that appear in the history
  const seen = new Map<string, { dbIdentifier: string; recordIndex: number }>();
  const fieldKeys = new Set<string>();
  for (const entry of history.entries) {
    for (const rc of entry.recordChanges) {
      const key = rc.dbIdentifier;
      if (!seen.has(key)) {
        seen.set(key, {
          dbIdentifier: rc.dbIdentifier,
          recordIndex: rc.recordIndex,
        });
      }
      for (const c of rc.changes) {
        fieldKeys.add(`${key}:${c.fieldKey}`);
      }
    }
  }

  // Check each unique (record, field) pair for conflicts
  for (const compositeKey of fieldKeys) {
    const [dbId, fieldKey] = compositeKey.split(':');
    const rec = seen.get(dbId);
    if (!rec) continue;
    if (
      isManualEditOverridden(
        history,
        rec.recordIndex,
        fieldKey,
        rec.dbIdentifier,
      )
    ) {
      conflicts.push({
        dbIdentifier: rec.dbIdentifier,
        recordIndex: rec.recordIndex,
        fieldKey,
      });
    }
  }

  return conflicts;
}
