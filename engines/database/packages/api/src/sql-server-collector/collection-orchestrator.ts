/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ICollectionTaskState,
  ICollectionConnectionState,
} from '../schema/sqlserver-collector.js';
import { getConnection } from './connection-manager.js';
import { credentialStore } from './credential-store.js';
import { buildConnection } from './connection-helper.js';
import {
  runSqlFile,
  runSqlInline,
  type ISqlCmdConnection,
} from './sqlcmd-executor.js';
import { discoverEnvironment } from './environment-discovery.js';
import { INSTANCE_SUFFIX, mergeCsvFiles } from './csv-merger.js';
import { assertCallbackUrlAllowed } from '../utils/callback-url.js';
import { combineConnectionCsvs } from '../utils/combine-collection-csvs.js';
import { formatSqlErrors } from '../utils/errors.js';

// ─── Constants ──────────────────────────────────────────────────────────────

const DATA_DIR = process.env.DATA_DIR || '/data';
const TASKS_DIR = path.join(DATA_DIR, 'tasks');

/** How often to persist progress updates (ms) */
export const PROGRESS_INTERVAL_MS = 1_000;

/** SQL script that emits the instance-level CSV. */
const INSTANCE_COLLECTION_SCRIPT = 'instance_collection.sql';

/** Phase weights for progress calculation (must sum to 100) */
const PHASE_WEIGHTS: ReadonlyArray<{
  readonly phase: string;
  readonly weight: number;
}> = [
  { phase: 'preflight', weight: 5 },
  { phase: 'connection_test', weight: 5 },
  { phase: 'environment_discovery', weight: 10 },
  { phase: 'script_execution', weight: 70 },
  { phase: 'csv_merge', weight: 10 },
];

// ─── Task State Helpers ─────────────────────────────────────────────────────

async function ensureTasksDir(): Promise<void> {
  await fs.mkdir(TASKS_DIR, { recursive: true });
}

function sanitizeToken(token: string): string {
  return token.replace(/[^a-zA-Z0-9\-_]/g, '');
}

function getTaskFilePath(token: string): string {
  return path.join(
    TASKS_DIR,
    `sqlserver-collection-${sanitizeToken(token)}.json`,
  );
}

export async function readCollectionTaskState(
  token: string,
): Promise<ICollectionTaskState> {
  const filePath = getTaskFilePath(token);
  const content = await fs.readFile(filePath, 'utf-8');
  return JSON.parse(content) as ICollectionTaskState;
}

/** Monotonic counter to give each write a unique temp file. */
let writeSeq = 0;

async function writeTaskState(
  token: string,
  state: ICollectionTaskState,
): Promise<void> {
  const filePath = getTaskFilePath(token);
  // Write to a temp file then rename so concurrent readers never observe a
  // truncated file mid-write (rename is atomic on POSIX filesystems). The temp
  // name must be unique per write — the progress interval and the main flow can
  // both persist concurrently, and a shared temp name would let one write's
  // rename pull the file out from under the other's.
  const tmpPath = `${filePath}.${process.pid}.${writeSeq++}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(state, null, 2), 'utf-8');
  await fs.rename(tmpPath, filePath);
}

// ─── SQL Script Helpers ─────────────────────────────────────────────────────

function getSqlScriptsDir(): string {
  return path.join(__dirname, 'scripts');
}

async function verifySqlFile(fileName: string): Promise<void> {
  const filePath = path.join(getSqlScriptsDir(), fileName);
  try {
    await fs.access(filePath);
  } catch {
    throw new Error(
      `SQL script not found: ${filePath}. Ensure collection scripts are installed.`,
    );
  }
}

// ─── Output Directory ───────────────────────────────────────────────────────

/** The file the connections' CSVs are combined into, one per collection. */
const COMBINED_FILENAME = 'collection.csv';

/** The directory of one collection, holding a directory per connection. */
function getCollectionDir(token: string): string {
  return path.join(DATA_DIR, 'sqlserver-collections', sanitizeToken(token));
}

function getOutputDir(token: string, connectionId: string): string {
  return path.join(
    getCollectionDir(token),
    connectionId.replace(/[^a-zA-Z0-9\-_]/g, ''),
  );
}

async function ensureOutputDir(outputDir: string): Promise<void> {
  await fs.mkdir(outputDir, { recursive: true });
}

function sanitizeFileToken(value: string): string {
  return value.replace(/[^a-zA-Z0-9\-_]/g, '_');
}

// ─── Progress Calculation ───────────────────────────────────────────────────

function getPhaseWeight(phase: string): number {
  const entry = PHASE_WEIGHTS.find((p) => p.phase === phase);
  return entry?.weight ?? 0;
}

function getCompletedWeight(phase: string): number {
  let total = 0;
  for (const entry of PHASE_WEIGHTS) {
    if (entry.phase === phase) {
      break;
    }
    total += entry.weight;
  }
  return total;
}

export function calculateProgress(
  connections: ReadonlyArray<ICollectionConnectionState>,
): number {
  if (connections.length === 0) {
    return 0;
  }

  let totalWeight = 0;

  for (const conn of connections) {
    if (conn.status === 'completed') {
      totalWeight += 100;
    } else if (conn.status === 'failed') {
      totalWeight += getCompletedWeight(conn.currentPhase);
    } else if (conn.status === 'running') {
      totalWeight +=
        getCompletedWeight(conn.currentPhase) +
        getPhaseWeight(conn.currentPhase);
    }
  }

  return Math.min(Math.round(totalWeight / connections.length), 99);
}

// ─── Per-Connection Collection ──────────────────────────────────────────────

async function collectSingleConnection(
  connectionId: string,
  outputDir: string,
  updateState: (
    updater: (conn: ICollectionConnectionState) => ICollectionConnectionState,
  ) => void,
): Promise<void> {
  // Load connection config + credentials
  const config = await getConnection(connectionId);
  const creds = await credentialStore.getCredentials(connectionId);
  const connection = buildConnection(config, creds);

  // Connection test
  updateState((conn) => ({
    ...conn,
    status: 'running',
    currentPhase: 'connection_test',
    currentTarget: config.name,
  }));

  const testResult = await runSqlInline(connection, 'SELECT 1;\nGO\n', {
    timeout: 30_000,
  });

  if (testResult.exitCode !== 0 || testResult.errors.length > 0) {
    const errorMsg =
      testResult.errors.length > 0
        ? formatSqlErrors(testResult.errors)
        : `sqlcmd exited with code ${testResult.exitCode}`;
    throw new Error(`Connection test failed for ${config.name}: ${errorMsg}`);
  }

  // Environment discovery
  updateState((conn) => ({
    ...conn,
    currentPhase: 'environment_discovery',
    currentTarget: config.name,
  }));

  const envInfo = await discoverEnvironment({ connectionId });

  // Select SQL file
  await verifySqlFile(INSTANCE_COLLECTION_SCRIPT);

  // Script execution
  updateState((conn) => ({
    ...conn,
    currentPhase: 'script_execution',
    currentTarget: envInfo.instanceName || config.name,
  }));

  await ensureOutputDir(outputDir);

  const instanceCsv = await collectInstanceCsv(
    connection,
    outputDir,
    config.name,
  );

  const instanceLabel = sanitizeFileToken(
    `${envInfo.hostName || config.host}_${envInfo.instanceName || 'default'}`,
  );
  const instanceCsvPath = path.join(
    outputDir,
    `${instanceLabel}${INSTANCE_SUFFIX}`,
  );
  await fs.writeFile(instanceCsvPath, instanceCsv);

  // CSV merge
  updateState((conn) => ({
    ...conn,
    currentPhase: 'csv_merge',
    currentTarget: config.name,
  }));

  await mergeCsvFiles(outputDir);

  // Mark completed
  updateState((conn) => ({
    ...conn,
    status: 'completed',
    currentPhase: 'done',
    currentTarget: '',
  }));
}

async function collectInstanceCsv(
  connection: ISqlCmdConnection,
  cwd: string,
  targetName: string,
): Promise<string> {
  const result = await runSqlFile(
    connection,
    path.join(getSqlScriptsDir(), INSTANCE_COLLECTION_SCRIPT),
    { cwd, timeout: 300_000, untruncatedResults: true },
  );
  if (result.errors.length > 0) {
    throw new Error(
      `Collection script failed for ${targetName}: ${formatSqlErrors(result.errors)}`,
    );
  }
  return extractCsv(result.stdout);
}

/**
 * Strips any sqlcmd banner, blank lines, column-header underlines and row
 * counts, keeping only the CSV header line and the rows that follow it. The
 * header is identified by its stable first column.
 */
export function extractCsv(stdout: string): string {
  const lines = stdout.split('\n').map((l) => l.replace(/\r$/, ''));
  const headerIdx = lines.findIndex((l) => l.startsWith('Server Name,'));
  if (headerIdx < 0) {
    return stdout.trim() + '\n';
  }
  const kept = lines
    .slice(headerIdx)
    .filter((l) => /[^-\s]/.test(l) && !/^\(\d+ rows affected\)/.test(l));
  return kept.join('\n') + '\n';
}

// ─── Background Task ────────────────────────────────────────────────────────

async function runCollection(
  token: string,
  migrationId: string,
  callback: string,
  connectionIds: ReadonlyArray<string>,
  initialState: ICollectionTaskState,
): Promise<void> {
  let progressInterval: ReturnType<typeof setInterval> | undefined;

  // In-memory state avoids concurrent read-modify-write on disk
  let taskState: ICollectionTaskState = { ...initialState, status: 'running' };

  const persistState = async (): Promise<void> => {
    await writeTaskState(token, taskState);
  };

  try {
    await persistState();

    // Start progress interval — writes in-memory state to disk periodically
    progressInterval = setInterval(async () => {
      try {
        const progress = calculateProgress(taskState.connections);
        taskState = { ...taskState, progress };
        await persistState();
      } catch (err) {
        console.warn(
          `[SqlServerCollector] Error updating progress for token ${token}:`,
          err,
        );
      }
    }, PROGRESS_INTERVAL_MS);

    console.log(
      `[SqlServerCollector] Starting collection for migration ${migrationId}...`,
    );

    // Collect each connection
    for (const connectionId of connectionIds) {
      const outputDir = getOutputDir(token, connectionId);

      // Synchronous in-memory updater — no disk reads, no race conditions
      const updateConnectionState = (
        updater: (
          conn: ICollectionConnectionState,
        ) => ICollectionConnectionState,
      ): void => {
        taskState = {
          ...taskState,
          connections: taskState.connections.map((conn) =>
            conn.connectionId === connectionId ? updater(conn) : conn,
          ),
        };
      };

      try {
        updateConnectionState((conn) => ({
          ...conn,
          status: 'running',
          currentPhase: 'preflight',
        }));

        await collectSingleConnection(
          connectionId,
          outputDir,
          updateConnectionState,
        );
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : 'Unknown error';

        console.error(
          `[SqlServerCollector] Connection ${connectionId} failed:`,
          errorMessage,
        );

        updateConnectionState((conn) => ({
          ...conn,
          status: 'failed',
          errors: [
            ...conn.errors,
            { code: 'COLLECTION_ERROR', message: errorMessage },
          ],
        }));
      }
    }

    // Stop progress interval
    clearInterval(progressInterval);
    progressInterval = undefined;

    // Determine final state. The databases of every connection that
    // completed are combined into one CSV, so a connection that failed does
    // not keep the others' databases out of the import.
    const completed = taskState.connections.filter(
      (c) => c.status === 'completed',
    );
    const failed = taskState.connections.filter(
      (c) => c.status !== 'completed',
    );

    let csvFilePath: string | null = null;
    if (completed.length > 0) {
      csvFilePath = await combineConnectionCsvs(
        completed.map((c) => ({
          connectionId: c.connectionId,
          filePath: path.join(
            getOutputDir(token, c.connectionId),
            'sqlserver_collection_merged.csv',
          ),
        })),
        path.join(getCollectionDir(token), COMBINED_FILENAME),
      );
    }

    const status =
      failed.length === 0
        ? 'completed'
        : completed.length > 0
          ? 'partial'
          : 'failed';

    taskState = {
      ...taskState,
      status,
      progress:
        status === 'failed' ? calculateProgress(taskState.connections) : 100,
      csvFilePath,
      completedAt: new Date().toISOString(),
    };

    await persistState();

    console.log(`[SqlServerCollector] Collection ${status} for token ${token}`);

    // Fire callback
    try {
      const callbackBody =
        completed.length > 0
          ? {
              token,
              status: 'success',
              output: {
                csvFilePath,
                failedConnections: failed.map((c) => c.connectionName),
              },
            }
          : {
              token,
              status: 'failure',
              error: {
                code: 'COLLECTION_PARTIAL_FAILURE',
                message: 'Every connection failed during collection',
                timestamp: new Date().toISOString(),
              },
            };

      const response = await fetch(callback, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(callbackBody),
      });

      if (!response.ok) {
        console.error(
          `[SqlServerCollector] Callback failed for token ${token}: ${response.status} ${response.statusText}`,
        );
      } else {
        console.log(
          `[SqlServerCollector] Callback successful for token ${token}`,
        );
      }
    } catch (callbackError) {
      console.error(
        `[SqlServerCollector] Callback error for token ${token}:`,
        callbackError,
      );
    }
  } catch (error) {
    console.error(
      `[SqlServerCollector] Fatal error during collection for token ${token}:`,
      error,
    );

    if (progressInterval) {
      clearInterval(progressInterval);
    }

    // Update task state to failed
    try {
      taskState = {
        ...taskState,
        status: 'failed',
        progress: 0,
        completedAt: new Date().toISOString(),
      };
      await persistState();
    } catch {
      // Best effort state update
    }

    // Fire failure callback
    try {
      await fetch(callback, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          status: 'failure',
          error: {
            code: 'COLLECTION_FAILED',
            message:
              error instanceof Error ? error.message : 'Collection failed',
            timestamp: new Date().toISOString(),
          },
        }),
      });
    } catch (callbackError) {
      console.error(
        `[SqlServerCollector] Failed to send failure callback for token ${token}:`,
        callbackError,
      );
    }
  }
}

// ─── Exported API ───────────────────────────────────────────────────────────

export async function startCollection(
  token: string,
  migrationId: string,
  callback: string,
  connectionIds: ReadonlyArray<string>,
): Promise<void> {
  // Reject SSRF-prone callback targets before doing any work or firing the
  // background task, so the caller gets a synchronous validation error.
  assertCallbackUrlAllowed(callback);

  await ensureTasksDir();

  // Load connection configs to populate initial connection states
  const connectionStates: ICollectionConnectionState[] = [];
  for (const connectionId of connectionIds) {
    const config = await getConnection(connectionId);
    connectionStates.push({
      connectionId,
      connectionName: config.name,
      status: 'pending',
      currentPhase: '',
      currentTarget: '',
      errors: [],
    });
  }

  const initialState: ICollectionTaskState = {
    token,
    migrationId,
    status: 'pending',
    progress: 0,
    connections: connectionStates,
    csvFilePath: null,
    startedAt: new Date().toISOString(),
    completedAt: null,
  };

  await writeTaskState(token, initialState);

  // Fire-and-forget: start background collection without awaiting. runCollection
  // handles its own errors internally, but guard the detached promise so an
  // unexpected rejection can never surface as an unhandled rejection.
  runCollection(
    token,
    migrationId,
    callback,
    connectionIds,
    initialState,
  ).catch((err) => {
    console.error(
      `[SqlServerCollector] Unhandled error in background collection for token ${token}:`,
      err,
    );
  });
}
