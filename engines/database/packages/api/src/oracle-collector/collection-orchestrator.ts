/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ICollectionTaskState,
  ICollectionConnectionState,
} from '../schema/oracle-collector.js';
import { getConnection } from './connection-manager.js';
import { credentialStore } from './credential-store.js';
import { buildConnectString } from './sqlplus-executor.js';
import {
  holdCollectorSqlPlusSlot,
  runSqlFile,
  runSqlInline,
} from './collector-sqlplus.js';
import { discoverEnvironment } from './environment-discovery.js';
import { mergeCsvFiles } from './csv-merger.js';
import { assertCallbackUrlAllowed } from '../utils/callback-url.js';
import { combineConnectionCsvs } from '../utils/combine-collection-csvs.js';
import { limitPerKey } from '../utils/concurrency.js';
import { formatSqlErrors } from '../utils/errors.js';

// ─── Constants ──────────────────────────────────────────────────────────────

const DATA_DIR = process.env.DATA_DIR || '/data';
const TASKS_DIR = path.join(DATA_DIR, 'tasks');

/** How often to persist progress updates (ms) */
export const PROGRESS_INTERVAL_MS = 1_000;

/** Typed SQL file set — keyed by purpose, not position */
interface SqlFileSet {
  readonly instanceLevelScript: string;
  readonly databaseLevelScript: string;
  readonly databaseFeaturesScript: string;
}

/** SQL file sets per Oracle version */
const SQL_FILES_12C: SqlFileSet = {
  instanceLevelScript: 'instance_level_collection.sql',
  databaseLevelScript: 'database_level_collection.sql',
  databaseFeaturesScript: 'database_features_collection.sql',
};

const SQL_FILES_11G: SqlFileSet = {
  instanceLevelScript: 'instance_level_collection.sql',
  databaseLevelScript: 'database_level_collection_11g.sql',
  databaseFeaturesScript: 'database_features_collection_11g.sql',
};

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

/**
 * In-flight background collections, keyed by token. `startCollection` fires the
 * collection fire-and-forget (so the tRPC mutation can return immediately), but
 * records the running promise here so callers that need to observe completion —
 * primarily tests — can await it deterministically instead of polling. The
 * entry is removed once the collection settles.
 */
const inFlightCollections = new Map<string, Promise<void>>();

/**
 * How many connections to one Source host are collected at once, across every
 * collection in the engine. Several instances on one host, or the PDBs of one
 * CDB, share its CPU and I/O; the scripts read mostly V$ views but also
 * DBA_TABLES / DBA_TAB_COLUMNS, which grow with the table count. Not
 * measured: the same number as DataPump's SOURCE_HOST_LIMIT, so that a CDB
 * with many PDBs does not get a session per PDB at once. How many sqlplus run
 * in total is `collector-sqlplus`'s gate, held by a connection for its whole
 * collection: its scripts run one after another, so one slot is enough.
 */
export const COLLECTION_PER_SOURCE_HOST = 2;

const perSourceHost = limitPerKey(COLLECTION_PER_SOURCE_HOST);

/** The key a connection's Source host is queued under. */
export function sourceHostQueueKey(host: string): string {
  return host.trim().toLowerCase();
}

/**
 * Await the in-flight background collection for a token, if one is running.
 * Resolves immediately when there is no active collection for the token.
 * `runCollection` never rejects (it handles its own errors), so this never
 * rejects either.
 */
export async function awaitCollection(token: string): Promise<void> {
  await inFlightCollections.get(token);
}

/**
 * Await all in-flight background collections. Used to drain outstanding work
 * (e.g. in test teardown) so nothing keeps writing to disk after callers have
 * finished. Never rejects.
 */
export async function awaitAllCollections(): Promise<void> {
  await Promise.all(inFlightCollections.values());
}

// ─── Task State Helpers ─────────────────────────────────────────────────────

async function ensureTasksDir(): Promise<void> {
  await fs.mkdir(TASKS_DIR, { recursive: true });
}

function sanitizeToken(token: string): string {
  return token.replace(/[^a-zA-Z0-9\-_]/g, '');
}

function getTaskFilePath(token: string): string {
  return path.join(TASKS_DIR, `oracle-collection-${sanitizeToken(token)}.json`);
}

export async function readCollectionTaskState(
  token: string,
): Promise<ICollectionTaskState> {
  const filePath = getTaskFilePath(token);
  const content = await fs.readFile(filePath, 'utf-8');
  return JSON.parse(content) as ICollectionTaskState;
}

async function writeTaskState(
  token: string,
  state: ICollectionTaskState,
): Promise<void> {
  const filePath = getTaskFilePath(token);
  // Write atomically: the fire-and-forget background task rewrites this file
  // while readCollectionTaskState polls it, so a plain writeFile lets a reader
  // observe a half-written file (JSON parse error). Write to a temp file and
  // rename — rename is atomic on the same filesystem, so readers always see a
  // complete file (either the old one or the new one).
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(state, null, 2), 'utf-8');
  await fs.rename(tmpPath, filePath);
}

// ─── SQL Script Helpers ─────────────────────────────────────────────────────

function getSqlScriptsDir(): string {
  return path.join(__dirname, 'scripts');
}

function getSqlFiles(oracleVersion: '11g' | '12c+'): SqlFileSet {
  return oracleVersion === '11g' ? SQL_FILES_11G : SQL_FILES_12C;
}

async function verifySqlFiles(sqlFiles: SqlFileSet): Promise<void> {
  const scriptsDir = getSqlScriptsDir();

  for (const file of Object.values(sqlFiles)) {
    const filePath = path.join(scriptsDir, file);
    try {
      await fs.access(filePath);
    } catch {
      throw new Error(
        `SQL script not found: ${filePath}. Ensure collection scripts are installed.`,
      );
    }
  }
}

// ─── PDB Connect String Builder ─────────────────────────────────────────────

function buildPdbConnectString(
  username: string,
  password: string,
  host: string,
  port: number,
  pdbServiceName: string,
): string {
  return buildConnectString(
    username,
    password,
    host,
    port,
    'SERVICE_NAME',
    pdbServiceName,
  );
}

// ─── Output Directory ───────────────────────────────────────────────────────

/** The file the connections' CSVs are combined into, one per collection. */
const COMBINED_FILENAME = 'collection.csv';

/** The directory of one collection, holding a directory per connection. */
function getCollectionDir(token: string): string {
  return path.join(DATA_DIR, 'oracle-collections', sanitizeToken(token));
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
  const connectString = buildConnectString(
    creds.username,
    creds.password,
    config.host,
    config.port,
    config.connectType,
    config.connectValue,
  );

  // Connection test
  updateState((conn) => ({
    ...conn,
    status: 'running',
    currentPhase: 'connection_test',
    currentTarget: config.name,
  }));

  const testResult = await runSqlInline(
    connectString,
    "SELECT 'OK' FROM DUAL;\nEXIT;\n",
    { timeout: 30_000 },
  );

  if (testResult.exitCode !== 0 || testResult.errors.length > 0) {
    const errorMsg =
      testResult.errors.length > 0
        ? formatSqlErrors(testResult.errors)
        : `sqlplus exited with code ${testResult.exitCode}`;
    throw new Error(`Connection test failed for ${config.name}: ${errorMsg}`);
  }

  // Environment discovery
  updateState((conn) => ({
    ...conn,
    currentPhase: 'environment_discovery',
    currentTarget: config.name,
  }));

  const envInfo = await discoverEnvironment({ connectionId });

  // Select SQL files
  const sqlFiles = getSqlFiles(config.oracleVersion);
  await verifySqlFiles(sqlFiles);

  const scriptsDir = getSqlScriptsDir();
  const instanceScript = path.join(scriptsDir, sqlFiles.instanceLevelScript);
  const databaseScript = path.join(scriptsDir, sqlFiles.databaseLevelScript);
  const featuresScript = path.join(scriptsDir, sqlFiles.databaseFeaturesScript);

  // Script execution
  updateState((conn) => ({
    ...conn,
    currentPhase: 'script_execution',
    currentTarget: 'instance_level',
  }));

  await ensureOutputDir(outputDir);

  // Execute instance level collection
  await runSqlFile(connectString, instanceScript, {
    cwd: outputDir,
    timeout: 300_000,
  });

  // Execute database/features scripts per PDB or on root
  if (envInfo.isCdb && envInfo.pdbs.length > 0) {
    for (const pdb of envInfo.pdbs) {
      updateState((conn) => ({
        ...conn,
        currentTarget: `database_level:${pdb.name}`,
      }));

      const pdbConnectString = buildPdbConnectString(
        creds.username,
        creds.password,
        config.host,
        config.port,
        pdb.name,
      );

      await runSqlFile(pdbConnectString, databaseScript, {
        cwd: outputDir,
        timeout: 300_000,
      });

      updateState((conn) => ({
        ...conn,
        currentTarget: `features:${pdb.name}`,
      }));

      await runSqlFile(pdbConnectString, featuresScript, {
        cwd: outputDir,
        timeout: 300_000,
      });
    }
  } else {
    updateState((conn) => ({
      ...conn,
      currentTarget: 'database_level',
    }));

    await runSqlFile(connectString, databaseScript, {
      cwd: outputDir,
      timeout: 300_000,
    });

    updateState((conn) => ({
      ...conn,
      currentTarget: 'features',
    }));

    await runSqlFile(connectString, featuresScript, {
      cwd: outputDir,
      timeout: 300_000,
    });
  }

  // CSV merge
  updateState((conn) => ({
    ...conn,
    currentPhase: 'csv_merge',
    currentTarget: config.name,
  }));

  await mergeCsvFiles(outputDir, config.host, config.port);

  // Mark completed
  updateState((conn) => ({
    ...conn,
    status: 'completed',
    currentPhase: 'done',
    currentTarget: '',
  }));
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

  // Serialize disk writes through a promise chain so they land in call order.
  // The progress-interval writer and the main flow both call persistState;
  // without serialization an async progress write (status 'running') fired just
  // before the interval is cleared can settle AFTER the final 'completed' write
  // and clobber it back to 'running'. Chaining guarantees the last call wins.
  let writeChain: Promise<void> = Promise.resolve();
  const persistState = (): Promise<void> => {
    const snapshot = taskState;
    writeChain = writeChain.then(() => writeTaskState(token, snapshot));
    return writeChain;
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
          `[OracleCollector] Error updating progress for token ${token}:`,
          err,
        );
      }
    }, PROGRESS_INTERVAL_MS);

    console.log(
      `[OracleCollector] Starting collection for migration ${migrationId}...`,
    );

    // Collect the connections in parallel, each waiting for a slot on its host
    const collectOne = async (connectionId: string): Promise<void> => {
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
        // Pending until both its host and the engine have a free slot, so a
        // connection reads as running only once its sqlplus can start. The
        // host slot is always taken first and the engine one never held
        // while waiting for a host, so the two waits cannot form a cycle.
        const { host } = await getConnection(connectionId);
        await perSourceHost(sourceHostQueueKey(host), () =>
          holdCollectorSqlPlusSlot(async () => {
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
          }),
        );
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : 'Unknown error';

        console.error(
          `[OracleCollector] Connection ${connectionId} failed:`,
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
    };
    await Promise.all(connectionIds.map(collectOne));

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
            'oracle_collection_merged.csv',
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

    console.log(`[OracleCollector] Collection ${status} for token ${token}`);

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
          `[OracleCollector] Callback failed for token ${token}: ${response.status} ${response.statusText}`,
        );
      } else {
        console.log(`[OracleCollector] Callback successful for token ${token}`);
      }
    } catch (callbackError) {
      console.error(
        `[OracleCollector] Callback error for token ${token}:`,
        callbackError,
      );
    }
  } catch (error) {
    console.error(
      `[OracleCollector] Fatal error during collection for token ${token}:`,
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
        `[OracleCollector] Failed to send failure callback for token ${token}:`,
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

  // Fire-and-forget: start background collection without awaiting, but record
  // the running promise so observers (e.g. tests) can await completion. The
  // entry is cleared once the collection settles.
  const running = runCollection(
    token,
    migrationId,
    callback,
    connectionIds,
    initialState,
  ).finally(() => {
    inFlightCollections.delete(token);
  });
  inFlightCollections.set(token, running);
}
