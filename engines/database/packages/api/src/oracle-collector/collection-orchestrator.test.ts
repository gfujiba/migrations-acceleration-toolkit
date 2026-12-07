/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

// ─── Mocks ──────────────────────────────────────────────────────────────────

const mockGetConnection = vi.fn();
const mockGetCredentials = vi.fn();
const mockBuildConnectString = vi.fn();
const mockRunSqlFile = vi.fn();
const mockRunSqlInline = vi.fn();
const mockDiscoverEnvironment = vi.fn();
const mockMergeCsvFiles = vi.fn();
const mockFetch = vi.fn();

vi.mock('./connection-manager.js', () => ({
  getConnection: (...args: unknown[]) => mockGetConnection(...args),
}));

vi.mock('./credential-store.js', () => ({
  credentialStore: {
    getCredentials: (...args: unknown[]) => mockGetCredentials(...args),
  },
}));

vi.mock('./sqlplus-executor.js', () => ({
  buildConnectString: (...args: unknown[]) => mockBuildConnectString(...args),
  runSqlFile: (...args: unknown[]) => mockRunSqlFile(...args),
  runSqlInline: (...args: unknown[]) => mockRunSqlInline(...args),
}));

vi.mock('./environment-discovery.js', () => ({
  discoverEnvironment: (...args: unknown[]) => mockDiscoverEnvironment(...args),
}));

// Only the merge is mocked; combining connections' CSVs uses the real parser.
vi.mock('./csv-merger.js', async (importActual) => ({
  ...(await importActual<typeof import('./csv-merger.js')>()),
  mergeCsvFiles: (...args: unknown[]) => mockMergeCsvFiles(...args),
}));

// ─── Module Under Test ──────────────────────────────────────────────────────

let startCollection: (typeof import('./collection-orchestrator.js'))['startCollection'];
let readCollectionTaskState: (typeof import('./collection-orchestrator.js'))['readCollectionTaskState'];
let calculateProgress: (typeof import('./collection-orchestrator.js'))['calculateProgress'];
let awaitCollection: (typeof import('./collection-orchestrator.js'))['awaitCollection'];
let awaitAllCollections: (typeof import('./collection-orchestrator.js'))['awaitAllCollections'];
let PROGRESS_INTERVAL_MS: (typeof import('./collection-orchestrator.js'))['PROGRESS_INTERVAL_MS'];

// ─── Test Fixtures ──────────────────────────────────────────────────────────

let tmpDir: string;

const CONNECTION_ID = '550e8400-e29b-41d4-a716-446655440000';
const CONNECTION_ID_2 = '660e8400-e29b-41d4-a716-446655440001';
const CONNECTION_ID_3 = '770e8400-e29b-41d4-a716-446655440002';
const TOKEN = 'test-token-123';
const MIGRATION_ID = 'migration-001';
const CALLBACK_URL = 'https://mat.example.com/callback';

function makeConnectionConfig(
  id: string = CONNECTION_ID,
  overrides: Record<string, unknown> = {},
) {
  return {
    id,
    name: `test-connection-${id.slice(0, 8)}`,
    host: 'db.example.com',
    port: 1521,
    connectType: 'SERVICE_NAME',
    connectValue: 'ORCL',
    username: 'mat_collector',
    oracleVersion: '12c+',
    skipPdbDiscovery: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeCredentials() {
  return { username: 'mat_collector', password: 'secret' };
}

function makeNonCdbEnvironment() {
  return {
    version: '19.3.0.0.0',
    instanceName: 'ORCL',
    hostName: 'db-host',
    databaseName: 'ORCL',
    isCdb: false,
    isRac: false,
    nodeCount: 1,
    hasAwr: true,
    awrRetentionDays: 8,
    pdbs: [],
  };
}

function makeCdbEnvironment() {
  return {
    ...makeNonCdbEnvironment(),
    isCdb: true,
    pdbs: [
      { name: 'PDB1', conId: 3, openMode: 'READ WRITE' },
      { name: 'PDB2', conId: 4, openMode: 'READ WRITE' },
    ],
  };
}

function makeSuccessResult() {
  return {
    stdout: 'OK\n',
    stderr: '',
    exitCode: 0,
    errors: [],
  };
}

// ─── Setup / Teardown ───────────────────────────────────────────────────────

beforeEach(async () => {
  vi.clearAllMocks();
  vi.resetModules();
  vi.useFakeTimers();

  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oracle-orch-test-'));
  vi.stubEnv('DATA_DIR', tmpDir);

  // Ensure scripts directory exists with stub files
  const scriptsDir = path.join(
    path.dirname(new URL(import.meta.url).pathname),
    'scripts',
  );
  await fs.mkdir(scriptsDir, { recursive: true });
  for (const file of [
    'instance_level_collection.sql',
    'database_level_collection.sql',
    'database_features_collection.sql',
    'database_level_collection_11g.sql',
    'database_features_collection_11g.sql',
  ]) {
    try {
      await fs.access(path.join(scriptsDir, file));
    } catch {
      await fs.writeFile(path.join(scriptsDir, file), '-- stub\n');
    }
  }

  // Default mock implementations
  mockFetch.mockResolvedValue({ ok: true, status: 200, statusText: 'OK' });
  vi.stubGlobal('fetch', mockFetch);

  mockBuildConnectString.mockReturnValue(
    'mat_collector/secret@db.example.com:1521/ORCL',
  );
  mockRunSqlInline.mockResolvedValue(makeSuccessResult());
  mockRunSqlFile.mockResolvedValue(makeSuccessResult());
  // Write a one-row merged CSV the way the real merger does, so the
  // connections' files can be combined.
  mockMergeCsvFiles.mockImplementation(async (outputDir: string) => {
    const file = path.join(outputDir, 'oracle_collection_merged.csv');
    await fs.mkdir(outputDir, { recursive: true });
    await fs.writeFile(
      file,
      `dbIdentifier,clusterName\nDB_${path.basename(outputDir).slice(0, 8)},host\n`,
    );
    return file;
  });

  const mod = await import('./collection-orchestrator.js');
  startCollection = mod.startCollection;
  readCollectionTaskState = mod.readCollectionTaskState;
  calculateProgress = mod.calculateProgress;
  awaitCollection = mod.awaitCollection;
  awaitAllCollections = mod.awaitAllCollections;
  PROGRESS_INTERVAL_MS = mod.PROGRESS_INTERVAL_MS;
});

afterEach(async () => {
  // Drain any collection still running in the background (e.g. tests that
  // intentionally don't wait for completion). Otherwise a detached task keeps
  // writing to tmpDir and races the rm below, surfacing as ENOTEMPTY. Pump fake
  // timers concurrently so the collection's awaited timers can fire.
  let drained = false;
  const done = awaitAllCollections().finally(() => {
    drained = true;
  });
  while (!drained) {
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);
  }
  await done;

  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// ─── Helper: wait for background task ───────────────────────────────────────

/**
 * Deterministically wait for a background collection to finish.
 *
 * The collection runs fire-and-forget with real (mocked) async I/O while the
 * suite uses fake timers, so polling the state file with timer advances races
 * the background chain and flakes under load. Instead we await the collection's
 * own in-flight promise (exposed via `awaitCollection`) and, concurrently, keep
 * pumping fake timers so the progress-persister `setInterval` and any awaited
 * timers can fire until the collection settles.
 */
async function waitForCompletion(token: string): Promise<void> {
  let settled = false;
  const done = awaitCollection(token).finally(() => {
    settled = true;
  });

  // Pump fake timers until the collection settles. `advanceTimersByTimeAsync`
  // flushes microtasks between fires, letting the awaited collection chain make
  // progress; the loop exits as soon as its promise resolves.
  while (!settled) {
    await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);
  }

  await done;
}

// ─── calculateProgress ─────────────────────────────────────────────────────

describe('calculateProgress', () => {
  it('returns 0 for empty connections', () => {
    expect(calculateProgress([])).toBe(0);
  });

  it('returns 99 max for all running at csv_merge phase', () => {
    const connections = [
      {
        connectionId: CONNECTION_ID,
        connectionName: 'test',
        status: 'running' as const,
        currentPhase: 'csv_merge',
        currentTarget: '',
        errors: [],
      },
    ];
    // completed weight before csv_merge: 5+5+10+70=90, plus csv_merge weight 10 = 100
    // but capped at 99
    expect(calculateProgress(connections)).toBe(99);
  });

  it('calculates weighted progress for mixed statuses', () => {
    const connections = [
      {
        connectionId: CONNECTION_ID,
        connectionName: 'conn1',
        status: 'completed' as const,
        currentPhase: 'done',
        currentTarget: '',
        errors: [],
      },
      {
        connectionId: CONNECTION_ID_2,
        connectionName: 'conn2',
        status: 'running' as const,
        currentPhase: 'environment_discovery',
        currentTarget: '',
        errors: [],
      },
    ];
    // conn1: 100 (completed)
    // conn2: completed weight before env_discovery (5+5=10) + env_discovery weight (10) = 20
    // total: (100+20)/2 = 60
    expect(calculateProgress(connections)).toBe(60);
  });

  it('handles failed connections', () => {
    const connections = [
      {
        connectionId: CONNECTION_ID,
        connectionName: 'conn1',
        status: 'failed' as const,
        currentPhase: 'connection_test',
        currentTarget: '',
        errors: [{ code: 'ERR', message: 'failed' }],
      },
    ];
    // failed at connection_test: completed weight = 5 (preflight only)
    // (5) / 1 = 5
    expect(calculateProgress(connections)).toBe(5);
  });
});

// ─── Task State Lifecycle ───────────────────────────────────────────────────

describe('task state lifecycle', () => {
  it('creates initial state with correct structure', async () => {
    mockGetConnection.mockResolvedValue(makeConnectionConfig());
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockResolvedValue(makeNonCdbEnvironment());

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [CONNECTION_ID]);

    // The fire-and-forget background task may already have started,
    // so status could be 'pending' or 'running' by the time we read.
    const state = await readCollectionTaskState(TOKEN);
    expect(state.token).toBe(TOKEN);
    expect(state.migrationId).toBe(MIGRATION_ID);
    expect(['pending', 'running']).toContain(state.status);
    expect(state.csvFilePath).toBeNull();
    expect(state.completedAt).toBeNull();
    expect(state.connections).toHaveLength(1);
    expect(state.connections[0].connectionId).toBe(CONNECTION_ID);
    expect(state.connections[0].connectionName).toBe(
      `test-connection-${CONNECTION_ID.slice(0, 8)}`,
    );
  });

  it('transitions to running and then completed on success', async () => {
    mockGetConnection.mockResolvedValue(makeConnectionConfig());
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockResolvedValue(makeNonCdbEnvironment());

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [CONNECTION_ID]);
    await waitForCompletion(TOKEN);

    const state = await readCollectionTaskState(TOKEN);
    expect(state.status).toBe('completed');
    expect(state.progress).toBe(100);
    expect(state.completedAt).not.toBeNull();
    expect(state.connections[0].status).toBe('completed');
  });

  it('records the host and port it connected to as the Source host and port of what it collected', async () => {
    mockGetConnection.mockResolvedValue(makeConnectionConfig());
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockResolvedValue(makeNonCdbEnvironment());

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [CONNECTION_ID]);
    await waitForCompletion(TOKEN);

    expect(mockMergeCsvFiles).toHaveBeenCalledWith(
      expect.any(String),
      'db.example.com',
      1521,
    );
  });

  it('transitions to failed when all connections fail', async () => {
    mockGetConnection.mockResolvedValue(makeConnectionConfig());
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockRunSqlInline.mockResolvedValue({
      stdout: '',
      stderr: '',
      exitCode: 1,
      errors: [
        {
          code: 'ORA-01017',
          message: 'invalid username/password; logon denied',
        },
      ],
    });

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [CONNECTION_ID]);
    await waitForCompletion(TOKEN);

    const state = await readCollectionTaskState(TOKEN);
    expect(state.status).toBe('failed');
    expect(state.connections[0].status).toBe('failed');
    expect(state.connections[0].errors.length).toBeGreaterThan(0);
  });
});

// ─── Happy Path: Non-CDB ───────────────────────────────────────────────────

describe('single connection, non-CDB', () => {
  it('executes correct SQL files in order', async () => {
    mockGetConnection.mockResolvedValue(makeConnectionConfig());
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockResolvedValue(makeNonCdbEnvironment());

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [CONNECTION_ID]);
    await waitForCompletion(TOKEN);

    // instance_level + database_level + features = 3 runSqlFile calls
    expect(mockRunSqlFile).toHaveBeenCalledTimes(3);

    // Verify instance level called first
    const firstCall = mockRunSqlFile.mock.calls[0];
    expect(firstCall[1]).toContain('instance_level_collection.sql');

    // Verify database level called second
    const secondCall = mockRunSqlFile.mock.calls[1];
    expect(secondCall[1]).toContain('database_level_collection.sql');

    // Verify features called third
    const thirdCall = mockRunSqlFile.mock.calls[2];
    expect(thirdCall[1]).toContain('database_features_collection.sql');
  });

  it('fires success callback', async () => {
    mockGetConnection.mockResolvedValue(makeConnectionConfig());
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockResolvedValue(makeNonCdbEnvironment());

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [CONNECTION_ID]);
    await waitForCompletion(TOKEN);

    expect(mockFetch).toHaveBeenCalledWith(
      CALLBACK_URL,
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(callBody.token).toBe(TOKEN);
    expect(callBody.status).toBe('success');
  });
});

// ─── Happy Path: CDB with PDBs ─────────────────────────────────────────────

describe('single connection, CDB with PDBs', () => {
  it('executes per-PDB scripts', async () => {
    mockGetConnection.mockResolvedValue(makeConnectionConfig());
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockResolvedValue(makeCdbEnvironment());

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [CONNECTION_ID]);
    await waitForCompletion(TOKEN);

    // instance_level (1) + per-PDB database_level (2) + per-PDB features (2) = 5
    expect(mockRunSqlFile).toHaveBeenCalledTimes(5);

    // Verify PDB connect strings were built
    // buildConnectString called: once for root connect + once per PDB (2 PDBs * 2 scripts each = 4 PDB builds)
    // But buildPdbConnectString calls buildConnectString with SERVICE_NAME for each PDB
    const pdbCalls = mockBuildConnectString.mock.calls.filter(
      (call: unknown[]) =>
        call[4] === 'SERVICE_NAME' &&
        (call[5] === 'PDB1' || call[5] === 'PDB2'),
    );
    expect(pdbCalls.length).toBeGreaterThanOrEqual(2);
  });
});

// ─── 11g SQL Files ──────────────────────────────────────────────────────────

describe('11g connection', () => {
  it('uses 11g SQL file variants', async () => {
    mockGetConnection.mockResolvedValue(
      makeConnectionConfig(CONNECTION_ID, { oracleVersion: '11g' }),
    );
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockResolvedValue({
      ...makeNonCdbEnvironment(),
      version: '11.2.0.4.0',
    });

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [CONNECTION_ID]);
    await waitForCompletion(TOKEN);

    const sqlPaths = mockRunSqlFile.mock.calls.map(
      (call: unknown[]) => call[1],
    );
    expect(sqlPaths[0]).toContain('instance_level_collection.sql');
    expect(sqlPaths[1]).toContain('database_level_collection_11g.sql');
    expect(sqlPaths[2]).toContain('database_features_collection_11g.sql');
  });
});

// ─── Error Handling ─────────────────────────────────────────────────────────

describe('error handling', () => {
  it('records per-connection error on connection failure', async () => {
    mockGetConnection.mockResolvedValue(makeConnectionConfig());
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockRunSqlInline.mockResolvedValue({
      stdout: '',
      stderr: '',
      exitCode: 1,
      errors: [{ code: 'ORA-12541', message: 'TNS:no listener' }],
    });

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [CONNECTION_ID]);
    await waitForCompletion(TOKEN);

    const state = await readCollectionTaskState(TOKEN);
    expect(state.connections[0].status).toBe('failed');
    expect(state.connections[0].errors).toHaveLength(1);
    expect(state.connections[0].errors[0].code).toBe('COLLECTION_ERROR');
    expect(state.connections[0].errors[0].message).toContain('ORA-12541');
  });

  it('handles sqlplus not installed', async () => {
    mockGetConnection.mockResolvedValue(makeConnectionConfig());
    mockGetCredentials.mockResolvedValue(makeCredentials());
    // When sqlplus is unavailable, the first sqlplus call (connection test) rejects
    mockRunSqlInline.mockRejectedValue(
      new Error('sqlplus is not installed or not found on PATH'),
    );

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [CONNECTION_ID]);
    await waitForCompletion(TOKEN);

    const state = await readCollectionTaskState(TOKEN);
    // Connection fails, but task completes with failure status
    expect(state.connections[0].status).toBe('failed');
    expect(state.connections[0].errors[0].message).toContain('sqlplus');

    // Verify failure callback was sent
    const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(callBody.status).toBe('failure');
  });

  it('does not crash when callback fails', async () => {
    mockGetConnection.mockResolvedValue(makeConnectionConfig());
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockResolvedValue(makeNonCdbEnvironment());
    mockFetch.mockRejectedValue(new Error('Network error'));

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [CONNECTION_ID]);
    await waitForCompletion(TOKEN);

    // Should still complete the task state
    const state = await readCollectionTaskState(TOKEN);
    expect(state.status).toBe('completed');
    expect(state.connections[0].status).toBe('completed');
  });
});

// ─── Multiple Connections ───────────────────────────────────────────────────

describe('multiple connections', () => {
  it('processes all connections and reports partial failure', async () => {
    const config1 = makeConnectionConfig(CONNECTION_ID, { name: 'conn-1' });
    const config2 = makeConnectionConfig(CONNECTION_ID_2, { name: 'conn-2' });

    mockGetConnection.mockImplementation((id: string) => {
      if (id === CONNECTION_ID) return Promise.resolve(config1);
      return Promise.resolve(config2);
    });
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockImplementation(
      (input: { connectionId: string }) => {
        if (input.connectionId === CONNECTION_ID) {
          return Promise.resolve(makeNonCdbEnvironment());
        }
        return Promise.reject(new Error('Discovery failed for conn-2'));
      },
    );

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [
      CONNECTION_ID,
      CONNECTION_ID_2,
    ]);
    await waitForCompletion(TOKEN);

    const state = await readCollectionTaskState(TOKEN);
    expect(state.status).toBe('partial');
    expect(state.connections[0].status).toBe('completed');
    expect(state.connections[1].status).toBe('failed');
    expect(state.connections[1].errors.length).toBeGreaterThan(0);

    // Only the completed connection's databases are in the CSV
    const rows = (await fs.readFile(state.csvFilePath!, 'utf-8'))
      .trim()
      .split('\n')
      .slice(1);
    expect(rows.map((r) => r.split(',').at(-1))).toEqual([CONNECTION_ID]);

    // The callback reports success with the connection that failed
    const callBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(callBody.status).toBe('success');
    expect(callBody.output.failedConnections).toEqual(['conn-2']);
  });

  it('combines the databases of every connection into one CSV', async () => {
    mockGetConnection.mockImplementation((id: string) =>
      Promise.resolve(makeConnectionConfig(id, { name: id })),
    );
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockResolvedValue(makeNonCdbEnvironment());

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [
      CONNECTION_ID,
      CONNECTION_ID_2,
    ]);
    await waitForCompletion(TOKEN);

    const state = await readCollectionTaskState(TOKEN);
    expect(state.status).toBe('completed');
    const lines = (await fs.readFile(state.csvFilePath!, 'utf-8'))
      .trim()
      .split('\n');
    expect(lines[0]).toBe('dbIdentifier,clusterName,collectorConnectionId');
    expect(lines.slice(1).map((r) => r.split(',').at(-1))).toEqual([
      CONNECTION_ID,
      CONNECTION_ID_2,
    ]);
  });
});

describe('running connections in parallel', () => {
  /**
   * Make each connection test take 10 ms and record, per Source host, how many
   * were inside one at the same time.
   */
  function trackOverlap(sqlplusMs = 10) {
    const running = new Map<string, number>();
    const peakByHost = new Map<string, number>();
    let runningAll = 0;
    let peakAll = 0;
    mockBuildConnectString.mockImplementation(
      (_u: string, _p: string, host: string) => host,
    );
    mockRunSqlInline.mockImplementation(async (host: string) => {
      const now = (running.get(host) ?? 0) + 1;
      running.set(host, now);
      peakByHost.set(host, Math.max(peakByHost.get(host) ?? 0, now));
      peakAll = Math.max(peakAll, ++runningAll);
      await new Promise((r) => setTimeout(r, sqlplusMs));
      running.set(host, (running.get(host) ?? 1) - 1);
      runningAll--;
      return makeSuccessResult();
    });
    return { peakByHost, peakAll: () => peakAll };
  }

  const HOSTS: Record<string, string> = {
    [CONNECTION_ID]: 'db-a.example.com',
    [CONNECTION_ID_2]: 'db-b.example.com',
  };

  it('collects connections on different Source hosts at the same time', async () => {
    const overlap = trackOverlap();
    mockGetConnection.mockImplementation((id: string) =>
      Promise.resolve(makeConnectionConfig(id, { name: id, host: HOSTS[id] })),
    );
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockResolvedValue(makeNonCdbEnvironment());

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [
      CONNECTION_ID,
      CONNECTION_ID_2,
    ]);
    await waitForCompletion(TOKEN);

    expect(overlap.peakAll()).toBe(2);
    const state = await readCollectionTaskState(TOKEN);
    expect(state.status).toBe('completed');
  });

  it('collects at most two connections at a time per Source host, whatever its case or spaces', async () => {
    const overlap = trackOverlap();
    const hosts: Record<string, string> = {
      [CONNECTION_ID]: 'db.example.com',
      [CONNECTION_ID_2]: ' DB.example.com ',
      [CONNECTION_ID_3]: 'Db.Example.Com',
    };
    mockGetConnection.mockImplementation((id: string) =>
      Promise.resolve(makeConnectionConfig(id, { name: id, host: hosts[id] })),
    );
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockResolvedValue(makeNonCdbEnvironment());

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [
      CONNECTION_ID,
      CONNECTION_ID_2,
      CONNECTION_ID_3,
    ]);
    await waitForCompletion(TOKEN);

    expect(overlap.peakAll()).toBe(2);
    const state = await readCollectionTaskState(TOKEN);
    expect(state.status).toBe('completed');
  });

  it('counts one host across collections running together', async () => {
    // Long enough for every collection to reach its first sqlplus
    const overlap = trackOverlap(3_000);
    mockGetConnection.mockImplementation((id: string) =>
      Promise.resolve(makeConnectionConfig(id, { name: id })),
    );
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockResolvedValue(makeNonCdbEnvironment());

    const tokens = ['token-one', 'token-two', 'token-three'];
    const ids = [CONNECTION_ID, CONNECTION_ID_2, CONNECTION_ID_3];
    for (let i = 0; i < tokens.length; i++) {
      await startCollection(tokens[i], MIGRATION_ID, CALLBACK_URL, [ids[i]]);
    }
    for (const token of tokens) await waitForCompletion(token);

    expect(overlap.peakByHost.get('db.example.com')).toBe(2);
  });

  it('keeps a connection waiting for an engine slot pending, and finishes even when the connections fill every slot', async () => {
    // One slot and three connections on three hosts: each connection holds
    // the slot for its whole collection, and its own sqlplus calls inside
    // must not wait for a second one (that would hang forever).
    vi.stubEnv('MAT_COLLECTOR_SQLPLUS_LIMIT', '1');
    const overlap = trackOverlap();
    const hosts: Record<string, string> = {
      [CONNECTION_ID]: 'db-a.example.com',
      [CONNECTION_ID_2]: 'db-b.example.com',
      [CONNECTION_ID_3]: 'db-c.example.com',
    };
    mockGetConnection.mockImplementation((id: string) =>
      Promise.resolve(makeConnectionConfig(id, { name: id, host: hosts[id] })),
    );
    mockGetCredentials.mockResolvedValue(makeCredentials());
    // While the first connection discovers its environment, see what the
    // others read as once the state has been written.
    const seenWhileFirstRuns: string[][] = [];
    mockDiscoverEnvironment.mockImplementation(
      async (input: { connectionId: string }) => {
        if (input.connectionId === CONNECTION_ID) {
          await new Promise((r) => setTimeout(r, 2_500));
          // The state file is written with real I/O; read until it shows
          // this connection running.
          let state = await readCollectionTaskState(TOKEN);
          for (
            let i = 0;
            i < 100 && state.connections[0].status !== 'running';
            i++
          ) {
            state = await readCollectionTaskState(TOKEN);
          }
          seenWhileFirstRuns.push(state.connections.map((c) => c.status));
        }
        return makeNonCdbEnvironment();
      },
    );

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [
      CONNECTION_ID,
      CONNECTION_ID_2,
      CONNECTION_ID_3,
    ]);
    await waitForCompletion(TOKEN);

    expect(seenWhileFirstRuns).toEqual([['running', 'pending', 'pending']]);
    expect(overlap.peakAll()).toBe(1);
    const state = await readCollectionTaskState(TOKEN);
    expect(state.status).toBe('completed');
  });

  it('a connection that fails does not hold up the next one on its host', async () => {
    mockGetConnection.mockImplementation((id: string) =>
      Promise.resolve(makeConnectionConfig(id, { name: id })),
    );
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockImplementation(
      (input: { connectionId: string }) =>
        input.connectionId === CONNECTION_ID
          ? Promise.reject(new Error('Discovery failed'))
          : Promise.resolve(makeNonCdbEnvironment()),
    );

    // The third waits for a slot on the shared host, freed by the failure
    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [
      CONNECTION_ID,
      CONNECTION_ID_2,
      CONNECTION_ID_3,
    ]);
    await waitForCompletion(TOKEN);

    const state = await readCollectionTaskState(TOKEN);
    expect(state.status).toBe('partial');
    expect(state.connections.map((c) => c.status)).toEqual([
      'failed',
      'completed',
      'completed',
    ]);
  });
});

// ─── Progress Updates ───────────────────────────────────────────────────────

describe('progress updates', () => {
  it('exports PROGRESS_INTERVAL_MS as 1000', () => {
    expect(PROGRESS_INTERVAL_MS).toBe(1_000);
  });
});
