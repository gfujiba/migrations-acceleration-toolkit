/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * The databases a data collection gathers, shared by the Oracle and SQL
 * Server collectors: one row per database, entered in a table, then prepared
 * together — the collector user created, the connection saved and tested,
 * and its permissions checked — before they are all collected at once.
 *
 * Everything here is plain logic; the engine-specific calls come in through
 * `PrepareSteps`, so the order and the failure handling are tested without
 * the wizard.
 */

/** How the collector user comes to exist on each database. */
export type UserCreation =
  /** MAT creates it with the DBA credentials given, or uses it if it exists. */
  | 'automatic'
  /** A DBA creates it, with the SQL MAT shows or beforehand; MAT connects. */
  | 'manual';

/** Where a row stands in its preparation. */
export type TargetStatus =
  | 'idle'
  | 'provisioning'
  | 'saving'
  | 'testing'
  | 'checking'
  | 'ready'
  | 'failed';

/** The statuses a row passes through while it is being prepared. */
export const PREPARING_STATUSES: ReadonlySet<TargetStatus> = new Set([
  'provisioning',
  'saving',
  'testing',
  'checking',
]);

/** One database to collect. `E` is the engine's connection details. */
export interface TargetRow<E> {
  /** Stable key for the row in this wizard, not the connection id. */
  key: string;
  endpoint: E;
  /** DBA credentials for this database alone, when they differ. */
  dbaUsername?: string;
  dbaPassword?: string;
  /** How this database's collector user is made, when chosen per database. */
  userCreation: UserCreation;
  /** The saved connection, once there is one. */
  connectionId?: string;
  /** The collector user was created in an earlier attempt for this row. */
  userCreated: boolean;
  /** Left out of the collection by the user. */
  excluded: boolean;
  status: TargetStatus;
  error?: string;
}

/** The engine's part of preparing one database. Each throws on failure. */
export interface PrepareSteps<E> {
  /** Creates the collector user with the DBA credentials. */
  provision(row: TargetRow<E>): Promise<void>;
  /** Saves the connection (or updates it) and returns its id. */
  saveConnection(row: TargetRow<E>): Promise<string>;
  /** Connects as the collector user. */
  test(connectionId: string): Promise<void>;
  /** Checks the collector user's permissions; resolves with what is missing. */
  checkPermissions(connectionId: string): Promise<{ missing: string[] }>;
}

/** What preparing a row changed about it. */
export type RowUpdate<E> = Partial<
  Pick<TargetRow<E>, 'status' | 'error' | 'connectionId' | 'userCreated'>
>;

/** What the user can change about a row in the table. */
export type RowEdit<E> = Partial<
  Pick<
    TargetRow<E>,
    'endpoint' | 'dbaUsername' | 'dbaPassword' | 'userCreation'
  >
>;

/**
 * How `row`'s collector user is made: the row's own choice when the method is
 * chosen per database, the shared one otherwise.
 */
export function creationFor<E>(
  row: TargetRow<E>,
  shared: UserCreation,
  perRow: boolean,
): UserCreation {
  return perRow ? row.userCreation : shared;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Prepare one database: create the collector user (unless it exists), save
 * and test the connection, then check permissions. Every change is reported
 * through `update` as it happens, ending in `ready` or `failed` with why. A
 * retry skips the user once an earlier attempt created it, since creating it
 * again would fail on the user that is now there.
 */
export async function prepareTarget<E>(
  row: TargetRow<E>,
  creation: UserCreation,
  steps: PrepareSteps<E>,
  update: (change: RowUpdate<E>) => void,
): Promise<void> {
  let phase: TargetStatus = 'provisioning';
  try {
    if (creation === 'automatic' && !row.userCreated) {
      update({ status: 'provisioning', error: undefined });
      await steps.provision(row);
      update({ userCreated: true });
    }
    phase = 'saving';
    update({ status: 'saving', error: undefined });
    const connectionId = await steps.saveConnection(row);
    update({ connectionId });

    phase = 'testing';
    update({ status: 'testing', error: undefined });
    await steps.test(connectionId);

    phase = 'checking';
    update({ status: 'checking' });
    const { missing } = await steps.checkPermissions(connectionId);
    if (missing.length > 0) {
      update({
        status: 'failed',
        error: `Missing required permissions: ${missing.join(', ')}`,
      });
      return;
    }
    update({ status: 'ready', error: undefined });
  } catch (error) {
    update({ status: 'failed', error: `${phase}: ${messageOf(error)}` });
  }
}

/**
 * Run `task` for every item, at most `limit` at a time, in order of start.
 * Never rejects: each task handles its own failure.
 */
export async function runWithConcurrency<T>(
  items: ReadonlyArray<T>,
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      while (next < items.length) {
        const item = items[next++];
        try {
          await task(item);
        } catch {
          // A task reports its own failure; one must not stop the others.
        }
      }
    },
  );
  await Promise.all(workers);
}

/** The rows a preparation run takes: not excluded, and not ready yet. */
export function rowsToPrepare<E>(rows: ReadonlyArray<TargetRow<E>>) {
  return rows.filter((r) => !r.excluded && r.status !== 'ready');
}

/** The connections a collection gathers: every ready row not excluded. */
export function readyConnectionIds<E>(
  rows: ReadonlyArray<TargetRow<E>>,
): string[] {
  return rows.flatMap((r) =>
    !r.excluded && r.status === 'ready' && r.connectionId
      ? [r.connectionId]
      : [],
  );
}

/**
 * A row whose connection details changed must be prepared again. Its saved
 * connection is kept, to be updated rather than duplicated, and so is the
 * fact that its user was created, unless it now points somewhere else.
 */
export function editedRow<E>(
  row: TargetRow<E>,
  change: RowEdit<E>,
  sameDatabase: (a: E, b: E) => boolean,
): TargetRow<E> {
  const endpoint = change.endpoint ?? row.endpoint;
  const moved = !sameDatabase(row.endpoint, endpoint);
  return {
    ...row,
    ...change,
    endpoint,
    status: 'idle',
    error: undefined,
    userCreated: moved ? false : row.userCreated,
  };
}

// ─── Row list ────────────────────────────────────────────────────────────────

let rowSequence = 0;

/** A new row, not prepared yet. Keys are unique within the page. */
export function newTargetRow<E>(
  endpoint: E,
  extra: Partial<TargetRow<E>> = {},
): TargetRow<E> {
  rowSequence += 1;
  return {
    key: `row-${rowSequence}`,
    endpoint,
    userCreation: 'automatic',
    userCreated: false,
    excluded: false,
    status: 'idle',
    ...extra,
  };
}

/** What the wizard does to its list of rows. */
export type RowAction<E> =
  | { type: 'ADD_ROWS'; rows: TargetRow<E>[] }
  | {
      type: 'EDIT_ROW';
      key: string;
      change: RowEdit<E>;
    }
  | { type: 'PATCH_ROW'; key: string; change: RowUpdate<E> }
  | { type: 'REMOVE_ROW'; key: string }
  | { type: 'TOGGLE_EXCLUDE'; key: string };

const ROW_ACTIONS: ReadonlySet<string> = new Set([
  'ADD_ROWS',
  'EDIT_ROW',
  'PATCH_ROW',
  'REMOVE_ROW',
  'TOGGLE_EXCLUDE',
]);

export function isRowAction<E>(action: {
  type: string;
}): action is RowAction<E> {
  return ROW_ACTIONS.has(action.type);
}

/** The rows after `action`. Adding skips a database already listed. */
export function reduceRows<E>(
  rows: TargetRow<E>[],
  action: RowAction<E>,
  sameDatabase: (a: E, b: E) => boolean,
  hasAddress: (endpoint: E) => boolean,
): TargetRow<E>[] {
  const map = (key: string, fn: (row: TargetRow<E>) => TargetRow<E>) =>
    rows.map((row) => (row.key === key ? fn(row) : row));
  switch (action.type) {
    case 'ADD_ROWS': {
      const added: TargetRow<E>[] = [];
      for (const row of action.rows) {
        const listed =
          hasAddress(row.endpoint) &&
          [...rows, ...added].some((r) =>
            sameDatabase(r.endpoint, row.endpoint),
          );
        if (!listed) added.push(row);
      }
      return [...rows, ...added];
    }
    case 'EDIT_ROW':
      return map(action.key, (row) =>
        editedRow(row, action.change, sameDatabase),
      );
    case 'PATCH_ROW':
      return map(action.key, (row) => ({ ...row, ...action.change }));
    case 'REMOVE_ROW':
      return rows.filter((r) => r.key !== action.key);
    case 'TOGGLE_EXCLUDE':
      return map(action.key, (row) => ({ ...row, excluded: !row.excluded }));
  }
}

/** Every row back to not prepared, as a shared setting they use changed. */
export function resetRows<E>(rows: TargetRow<E>[]): TargetRow<E>[] {
  return rows.map((r) => ({ ...r, status: 'idle', error: undefined }));
}
