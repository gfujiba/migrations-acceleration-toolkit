/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  ORACLE_QUESTIONNAIRE_DEFAULTS,
  PROTECTED_ASSESSMENT_FIELDS,
  type IInventoryRecord,
} from '../schema/inventory.js';
import { SQLSERVER_QUESTIONNAIRE_DEFAULTS } from '../schema/sqlserver-inventory.js';
import { dbIdentifierKey } from '../schema/db-identifier.js';

/**
 * Fields a person answers or decides in the inventory rather than ones a
 * collector reads from the database. A collected row that does not carry
 * one of these columns keeps the value the inventory already has, instead of
 * the default the upload parser filled in.
 */
const ANSWERED_FIELDS: ReadonlySet<string> = new Set([
  ...Object.keys(ORACLE_QUESTIONNAIRE_DEFAULTS),
  ...Object.keys(SQLSERVER_QUESTIONNAIRE_DEFAULTS),
  'racRequired',
  'isReadReplicaRequired',
  'isRebuildingIndexesOnlineRequired',
  'included',
]);

/** The result of merging collected records into the current inventory. */
export interface IMergedInventory {
  /** The current records, with matches updated and the rest appended. */
  records: IInventoryRecord[];
  /** How many incoming records were new to the inventory. */
  addedCount: number;
  /** How many incoming records updated one already there. */
  updatedCount: number;
  /** Why an incoming record was left out, one sentence each. */
  conflicts: string[];
}

function sameWhenBothSet(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return true;
  if (a.trim() === '' || b.trim() === '') return true;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Ports differ only when both records have one; a record imported before
 * ports were recorded matches any. */
function samePortWhenBothSet(a: unknown, b: unknown): boolean {
  if (typeof a !== 'number' || typeof b !== 'number') return true;
  return a === b;
}

function placeOf(record: IInventoryRecord): string {
  const host = record.sourceHost?.trim() || 'an unknown host';
  return typeof record.sourcePort === 'number'
    ? `${host}:${record.sourcePort}`
    : host;
}

/**
 * Why `incoming` cannot update `existing`, which has the same resource name,
 * or undefined when it is the same database collected again. A different
 * Source host, port or CDB means two databases that happen to share a name,
 * as two instances that each have an `ORCL` do, on two hosts or on two
 * listeners of one host.
 */
function conflictWith(
  existing: IInventoryRecord,
  incoming: IInventoryRecord,
): string | undefined {
  if (existing.dbIdentifier !== incoming.dbIdentifier) {
    return `'${incoming.dbIdentifier}' gives the same AWS resource name as '${existing.dbIdentifier}', already in the inventory`;
  }
  if (
    !sameWhenBothSet(existing.sourceHost, incoming.sourceHost) ||
    !samePortWhenBothSet(existing.sourcePort, incoming.sourcePort)
  ) {
    return `'${incoming.dbIdentifier}' on ${placeOf(incoming)} has the same Database Identifier as the one on ${placeOf(existing)}, already in the inventory`;
  }
  if (!sameWhenBothSet(existing.cdbName, incoming.cdbName)) {
    return `'${incoming.dbIdentifier}' in CDB ${incoming.cdbName} has the same Database Identifier as the one in CDB ${existing.cdbName}, already in the inventory`;
  }
  return undefined;
}

/**
 * `incoming` collected again over `existing`: what the collector read wins,
 * while the assessment results and every answer the upload did not carry a
 * column for stay as they were, as do annotation fields the upload lacks.
 */
function updateRecord(
  existing: IInventoryRecord,
  incoming: IInventoryRecord,
  suppliedFields: ReadonlySet<string>,
): IInventoryRecord {
  const merged: Record<string, unknown> = { ...existing, ...incoming };
  const before = existing as Record<string, unknown>;
  for (const field of ANSWERED_FIELDS) {
    if (!suppliedFields.has(field) && field in before) {
      merged[field] = before[field];
    }
  }
  for (const field of PROTECTED_ASSESSMENT_FIELDS) {
    if (field in before) merged[field] = before[field];
  }
  return merged as IInventoryRecord;
}

/**
 * Merge records a collector produced into the inventory's current ones by
 * Database Identifier: one already there is updated in place, a new one is
 * appended, and a record the upload does not mention is kept. An incoming
 * record that shares a name with a different database already in the
 * inventory is left out, with the reason in `conflicts`.
 *
 * `suppliedFields` are the record fields the uploaded file had columns for.
 */
export function mergeCollectedRecords(
  current: ReadonlyArray<IInventoryRecord>,
  incoming: ReadonlyArray<IInventoryRecord>,
  suppliedFields: ReadonlySet<string>,
): IMergedInventory {
  const records = [...current];
  const indexByKey = new Map<string, number>();
  records.forEach((record, index) => {
    indexByKey.set(dbIdentifierKey(record.dbIdentifier), index);
  });

  let addedCount = 0;
  let updatedCount = 0;
  const conflicts: string[] = [];

  for (const record of incoming) {
    const key = dbIdentifierKey(record.dbIdentifier);
    const index = indexByKey.get(key);
    if (index === undefined) {
      indexByKey.set(key, records.length);
      records.push(record);
      addedCount++;
      continue;
    }
    const problem = conflictWith(records[index], record);
    if (problem) {
      conflicts.push(
        `${problem}, so it was not imported. Rename one of them, e.g. <CDB>_<PDB>`,
      );
      continue;
    }
    records[index] = updateRecord(records[index], record, suppliedFields);
    updatedCount++;
  }

  return { records, addedCount, updatedCount, conflicts };
}
