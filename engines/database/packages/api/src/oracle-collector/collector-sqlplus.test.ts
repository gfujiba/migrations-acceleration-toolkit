/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockRunSqlInline = vi.fn();
const mockRunSqlFile = vi.fn();

vi.mock('./sqlplus-executor.js', () => ({
  runSqlFile: (...args: unknown[]) => mockRunSqlFile(...args),
  runSqlInline: (...args: unknown[]) => mockRunSqlInline(...args),
}));

import {
  LIMIT_ENV,
  MAX_SQLPLUS,
  _resetCollectorSqlPlusGate,
  collectorSqlPlusLimit,
  holdCollectorSqlPlusSlot,
  runSqlFile,
  runSqlInline,
} from './collector-sqlplus.js';

const MiB = 1024 * 1024;
const HOST_MEMORY = 7936 * MiB; // t4g.large, as os.totalmem() reads it

describe('collectorSqlPlusLimit', () => {
  it('fits the container limit when the container has one', () => {
    // MAT's engine container: --memory 2g. (2048 - 512) / 64
    expect(
      collectorSqlPlusLimit({
        constrainedMemory: 2048 * MiB,
        totalMemory: HOST_MEMORY,
      }),
    ).toBe(24);
  });

  it('follows a bigger container limit without a code change', () => {
    expect(
      collectorSqlPlusLimit({
        constrainedMemory: 1024 * MiB,
        totalMemory: HOST_MEMORY,
      }),
    ).toBe(8);
  });

  it('uses the machine memory when the cgroup has no limit (a huge number)', () => {
    expect(
      collectorSqlPlusLimit({
        constrainedMemory: 18446744073709552000,
        totalMemory: 2048 * MiB,
      }),
    ).toBe(24);
  });

  it('uses the machine memory when there is no cgroup at all (0)', () => {
    expect(
      collectorSqlPlusLimit({ constrainedMemory: 0, totalMemory: 1024 * MiB }),
    ).toBe(8);
  });

  it(`caps at ${MAX_SQLPLUS} however much memory there is`, () => {
    expect(
      collectorSqlPlusLimit({ constrainedMemory: 0, totalMemory: HOST_MEMORY }),
    ).toBe(MAX_SQLPLUS);
  });

  it('runs one at a time when memory is below the reserve', () => {
    expect(
      collectorSqlPlusLimit({
        constrainedMemory: 256 * MiB,
        totalMemory: HOST_MEMORY,
      }),
    ).toBe(1);
  });

  it(`takes ${LIMIT_ENV} as given when it is a positive integer`, () => {
    const readings = {
      constrainedMemory: 2048 * MiB,
      totalMemory: HOST_MEMORY,
    };
    expect(collectorSqlPlusLimit({ ...readings, override: '3' })).toBe(3);
    expect(collectorSqlPlusLimit({ ...readings, override: '64' })).toBe(64);
    expect(collectorSqlPlusLimit({ ...readings, override: '0' })).toBe(24);
    expect(collectorSqlPlusLimit({ ...readings, override: 'two' })).toBe(24);
    expect(collectorSqlPlusLimit({ ...readings, override: '' })).toBe(24);
  });
});

describe('the collector sqlplus gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetCollectorSqlPlusGate();
    vi.stubEnv(LIMIT_ENV, '2');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    _resetCollectorSqlPlusGate();
  });

  it('never has more sqlplus running than the limit, across both kinds of call', async () => {
    let running = 0;
    let peak = 0;
    const release: Array<() => void> = [];
    const fake = () =>
      new Promise((resolve) => {
        peak = Math.max(peak, ++running);
        release.push(() => {
          running--;
          resolve({ stdout: '', stderr: '', exitCode: 0, errors: [] });
        });
      });
    mockRunSqlInline.mockImplementation(fake);
    mockRunSqlFile.mockImplementation(fake);

    const calls = [
      runSqlInline('c', 'SELECT 1 FROM DUAL;'),
      runSqlFile('c', '/a.sql'),
      runSqlInline('c', 'SELECT 2 FROM DUAL;'),
      runSqlFile('c', '/b.sql'),
    ];
    const flush = () => new Promise((r) => setTimeout(r, 0));
    await flush();
    expect(running).toBe(2);
    for (let next = release.shift(); next; next = release.shift()) {
      next();
      await flush();
    }
    await Promise.all(calls);
    expect(peak).toBe(2);
    expect(mockRunSqlInline).toHaveBeenCalledTimes(2);
    expect(mockRunSqlFile).toHaveBeenCalledTimes(2);
  });

  it('passes the arguments through unchanged', async () => {
    mockRunSqlFile.mockResolvedValue({
      stdout: 'x',
      stderr: '',
      exitCode: 0,
      errors: [],
    });
    const result = await runSqlFile('conn', '/s.sql', {
      cwd: '/out',
      timeout: 5,
    });
    expect(mockRunSqlFile).toHaveBeenCalledWith('conn', '/s.sql', {
      cwd: '/out',
      timeout: 5,
    });
    expect(result.stdout).toBe('x');
  });
});

describe('holdCollectorSqlPlusSlot', () => {
  const ok = { stdout: '', stderr: '', exitCode: 0, errors: [] };

  beforeEach(() => {
    vi.clearAllMocks();
    _resetCollectorSqlPlusGate();
    vi.stubEnv(LIMIT_ENV, '1');
    mockRunSqlInline.mockResolvedValue(ok);
    mockRunSqlFile.mockResolvedValue(ok);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    _resetCollectorSqlPlusGate();
  });

  it('lets the calls inside use the slot it holds, even when it holds the only one', async () => {
    const result = await holdCollectorSqlPlusSlot(async () => {
      await runSqlInline('c', 'SELECT 1 FROM DUAL;');
      await runSqlFile('c', '/a.sql');
      return 'done';
    });
    expect(result).toBe('done');
    expect(mockRunSqlInline).toHaveBeenCalledTimes(1);
    expect(mockRunSqlFile).toHaveBeenCalledTimes(1);
  });

  it('makes the next holder and a bare call wait until the slot is given back', async () => {
    const order: string[] = [];
    let release!: () => void;
    const first = holdCollectorSqlPlusSlot(async () => {
      order.push('first starts');
      await runSqlInline('c', 'SELECT 1 FROM DUAL;');
      await new Promise<void>((r) => (release = r));
      order.push('first ends');
    });
    const second = holdCollectorSqlPlusSlot(async () => {
      order.push('second starts');
      await runSqlFile('c', '/a.sql');
    });
    const bare = runSqlInline('c', 'SELECT 2 FROM DUAL;').then(() => {
      order.push('bare call ran');
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(['first starts']);
    release();
    await Promise.all([first, second, bare]);
    expect(order).toEqual([
      'first starts',
      'first ends',
      'second starts',
      'bare call ran',
    ]);
  });

  it('gives the slot back when the work fails', async () => {
    await expect(
      holdCollectorSqlPlusSlot(() => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');
    await expect(holdCollectorSqlPlusSlot(async () => 'next')).resolves.toBe(
      'next',
    );
  });
});
