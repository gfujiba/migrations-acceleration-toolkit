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

vi.mock('./sqlcmd-executor.js', () => ({
  runSqlFile: (...args: unknown[]) => mockRunSqlFile(...args),
  runSqlInline: (...args: unknown[]) => mockRunSqlInline(...args),
}));

vi.mock('./environment-discovery.js', () => ({
  discoverEnvironment: (...args: unknown[]) => mockDiscoverEnvironment(...args),
}));

vi.mock('./csv-merger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./csv-merger.js')>()),
  mergeCsvFiles: (...args: unknown[]) => mockMergeCsvFiles(...args),
}));

// ─── Module Under Test ──────────────────────────────────────────────────────

let startCollection: (typeof import('./collection-orchestrator.js'))['startCollection'];
let readCollectionTaskState: (typeof import('./collection-orchestrator.js'))['readCollectionTaskState'];
let calculateProgress: (typeof import('./collection-orchestrator.js'))['calculateProgress'];
let extractCsv: (typeof import('./collection-orchestrator.js'))['extractCsv'];

// ─── Test Fixtures ──────────────────────────────────────────────────────────

let tmpDir: string;

const CONNECTION_ID = '550e8400-e29b-41d4-a716-446655440000';
const CONNECTION_ID_2 = '660e8400-e29b-41d4-a716-446655440001';
const TOKEN = 'test-token-123';
const MIGRATION_ID = 'migration-001';
const CALLBACK_URL = 'https://mat.example.com/callback';

function makeConnectionConfig(id: string = CONNECTION_ID) {
  return {
    id,
    name: `test-connection-${id.slice(0, 8)}`,
    host: 'db.example.com',
    port: 1433,
    username: 'mat_collector',
    encrypt: true,
    trustServerCertificate: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeCredentials() {
  return { username: 'mat_collector', password: 'secret' };
}

function makeEnvironment() {
  return {
    version: '15.0.2000.5',
    productLevel: 'RTM',
    edition: 'Standard Edition',
    engineEdition: 2,
    instanceName: 'MSSQLSERVER',
    hostName: 'db-host',
    isClustered: false,
    isHadrEnabled: false,
    databaseCount: 1,
    databases: [{ name: 'AppDb', state: 'ONLINE', sizeMb: 100 }],
  };
}

function makeSuccessResult(stdout = 'Server Name,X\nSVR1,1\n') {
  return { stdout, stderr: '', exitCode: 0, errors: [] };
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.resetModules();

  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sqlserver-orch-test-'));
  vi.stubEnv('DATA_DIR', tmpDir);

  // Ensure the scripts directory has the expected stub file.
  const scriptsDir = path.join(
    path.dirname(new URL(import.meta.url).pathname),
    'scripts',
  );
  await fs.mkdir(scriptsDir, { recursive: true });
  try {
    await fs.access(path.join(scriptsDir, 'instance_collection.sql'));
  } catch {
    await fs.writeFile(
      path.join(scriptsDir, 'instance_collection.sql'),
      '-- stub\n',
    );
  }

  mockFetch.mockResolvedValue({ ok: true, status: 200, statusText: 'OK' });
  vi.stubGlobal('fetch', mockFetch);

  mockRunSqlInline.mockResolvedValue(makeSuccessResult());
  mockRunSqlFile.mockResolvedValue(makeSuccessResult());
  // Write a one-row merged CSV the way the real merger does, so the
  // connections' files can be combined.
  mockMergeCsvFiles.mockImplementation(async (outputDir: string) => {
    const file = path.join(outputDir, 'sqlserver_collection_merged.csv');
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
  extractCsv = mod.extractCsv;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Polls the persisted task state until it reaches a terminal status. The
 * background collection runs on real timers with fully-mocked I/O, so it
 * settles in milliseconds; we poll on real timers to stay deterministic rather
 * than racing fake timers against real filesystem writes.
 */
async function waitForCompletion(
  token: string,
  maxAttempts = 100,
): Promise<void> {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const state = await readCollectionTaskState(token);
      if (
        state.status === 'completed' ||
        state.status === 'partial' ||
        state.status === 'failed'
      ) {
        return;
      }
    } catch {
      // State file not yet written
    }
    await delay(10);
  }
}

// ─── extractCsv ───────────────────────────────────────────────────────────────

describe('extractCsv', () => {
  it('keeps the header and rows, stripping banner, underlines and "rows affected"', () => {
    const stdout = [
      'Some banner line',
      'Server Name,SQL Server Current Edition',
      '',
      '------------- ---',
      'SVR1,Standard',
      '(1 rows affected)',
    ].join('\n');
    expect(extractCsv(stdout)).toBe(
      'Server Name,SQL Server Current Edition\nSVR1,Standard\n',
    );
  });

  it('returns trimmed stdout when no header is found', () => {
    expect(extractCsv('  no header here  ')).toBe('no header here\n');
  });
});

// ─── calculateProgress ─────────────────────────────────────────────────────

describe('calculateProgress', () => {
  it('returns 0 for empty connections', () => {
    expect(calculateProgress([])).toBe(0);
  });

  it('returns 99 max for all running at csv_merge phase', () => {
    expect(
      calculateProgress([
        {
          connectionId: CONNECTION_ID,
          connectionName: 'test',
          status: 'running',
          currentPhase: 'csv_merge',
          currentTarget: '',
          errors: [],
        },
      ]),
    ).toBe(99);
  });

  it('calculates weighted progress for mixed statuses', () => {
    expect(
      calculateProgress([
        {
          connectionId: CONNECTION_ID,
          connectionName: 'conn1',
          status: 'completed',
          currentPhase: 'done',
          currentTarget: '',
          errors: [],
        },
        {
          connectionId: CONNECTION_ID_2,
          connectionName: 'conn2',
          status: 'running',
          currentPhase: 'environment_discovery',
          currentTarget: '',
          errors: [],
        },
      ]),
    ).toBe(60);
  });

  it('handles failed connections', () => {
    expect(
      calculateProgress([
        {
          connectionId: CONNECTION_ID,
          connectionName: 'conn1',
          status: 'failed',
          currentPhase: 'connection_test',
          currentTarget: '',
          errors: [{ code: 'ERR', message: 'failed' }],
        },
      ]),
    ).toBe(5);
  });
});

// ─── Task State Lifecycle ───────────────────────────────────────────────────

describe('task state lifecycle', () => {
  it('creates initial state with correct structure', async () => {
    mockGetConnection.mockResolvedValue(makeConnectionConfig());
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockResolvedValue(makeEnvironment());

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [CONNECTION_ID]);

    const state = await readCollectionTaskState(TOKEN);
    expect(state.token).toBe(TOKEN);
    expect(state.migrationId).toBe(MIGRATION_ID);
    expect(['pending', 'running']).toContain(state.status);
    expect(state.csvFilePath).toBeNull();
    expect(state.completedAt).toBeNull();
    expect(state.connections).toHaveLength(1);
    expect(state.connections[0].connectionId).toBe(CONNECTION_ID);

    // Drain the fire-and-forget background task so it does not write into the
    // temp dir during afterEach cleanup.
    await waitForCompletion(TOKEN);
  });

  it('transitions to completed on success', async () => {
    mockGetConnection.mockResolvedValue(makeConnectionConfig());
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockResolvedValue(makeEnvironment());

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [CONNECTION_ID]);
    await waitForCompletion(TOKEN);

    const state = await readCollectionTaskState(TOKEN);
    expect(state.status).toBe('completed');
    expect(state.progress).toBe(100);
    expect(state.completedAt).not.toBeNull();
    expect(state.connections[0].status).toBe('completed');
    expect(mockMergeCsvFiles).toHaveBeenCalled();
  });

  it('transitions to failed when the connection test fails', async () => {
    mockGetConnection.mockResolvedValue(makeConnectionConfig());
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockRunSqlInline.mockResolvedValue({
      stdout: '',
      stderr: '',
      exitCode: 1,
      errors: [{ code: 'Msg 18456', message: 'Login failed' }],
    });

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [CONNECTION_ID]);
    await waitForCompletion(TOKEN);

    const state = await readCollectionTaskState(TOKEN);
    expect(state.status).toBe('failed');
    expect(state.connections[0].status).toBe('failed');
    expect(state.connections[0].errors.length).toBeGreaterThan(0);
  });

  it('fires a success callback on completion', async () => {
    mockGetConnection.mockResolvedValue(makeConnectionConfig());
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockResolvedValue(makeEnvironment());

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [CONNECTION_ID]);
    await waitForCompletion(TOKEN);

    expect(mockFetch).toHaveBeenCalledWith(
      CALLBACK_URL,
      expect.objectContaining({ method: 'POST' }),
    );
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.status).toBe('success');
    expect(body.token).toBe(TOKEN);
  });

  it('marks partial failure when one of two connections fails', async () => {
    mockGetConnection.mockImplementation((id: string) =>
      Promise.resolve(makeConnectionConfig(id)),
    );
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockResolvedValue(makeEnvironment());

    // First connection's test passes; second connection's test fails.
    mockRunSqlInline
      .mockResolvedValueOnce(makeSuccessResult())
      .mockResolvedValueOnce({
        stdout: '',
        stderr: '',
        exitCode: 1,
        errors: [{ code: 'Msg 18456', message: 'Login failed' }],
      });

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [
      CONNECTION_ID,
      CONNECTION_ID_2,
    ]);
    await waitForCompletion(TOKEN);

    const state = await readCollectionTaskState(TOKEN);
    expect(state.status).toBe('partial');
    const statuses = state.connections.map((c) => c.status).sort();
    expect(statuses).toEqual(['completed', 'failed']);

    // The completed connection's databases are still offered for import.
    const completed = state.connections.find((c) => c.status === 'completed');
    const csv = await fs.readFile(state.csvFilePath!, 'utf-8');
    expect(csv.split('\n')[0]).toBe(
      'dbIdentifier,clusterName,collectorConnectionId',
    );
    expect(csv).toContain(`,${completed!.connectionId}\n`);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.status).toBe('success');
    expect(body.output.failedConnections).toHaveLength(1);
  });

  it('combines the databases of every connection into one CSV', async () => {
    mockGetConnection.mockImplementation((id: string) =>
      Promise.resolve(makeConnectionConfig(id)),
    );
    mockGetCredentials.mockResolvedValue(makeCredentials());
    mockDiscoverEnvironment.mockResolvedValue(makeEnvironment());

    await startCollection(TOKEN, MIGRATION_ID, CALLBACK_URL, [
      CONNECTION_ID,
      CONNECTION_ID_2,
    ]);
    await waitForCompletion(TOKEN);

    const state = await readCollectionTaskState(TOKEN);
    expect(state.status).toBe('completed');
    const rows = (await fs.readFile(state.csvFilePath!, 'utf-8'))
      .trim()
      .split('\n')
      .slice(1);
    expect(rows.map((r) => r.split(',').at(-1))).toEqual([
      CONNECTION_ID,
      CONNECTION_ID_2,
    ]);
  });
});
