/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Unit tests for mapWithConcurrency — the small pool used to bound the fan-out
 * of a mass assessment. Verifies order preservation, that concurrency never
 * exceeds the limit, and error propagation.
 */
import { describe, it, expect } from 'vitest';
import {
  createLimiter,
  limitPerKey,
  mapWithConcurrency,
} from './concurrency.js';

describe('mapWithConcurrency', () => {
  it('preserves input order regardless of completion order', async () => {
    const items = [30, 10, 20, 5];
    const result = await mapWithConcurrency(items, 2, async (ms, i) => {
      await new Promise((r) => setTimeout(r, ms));
      return `${i}:${ms}`;
    });
    expect(result).toEqual(['0:30', '1:10', '2:20', '3:5']);
  });

  it('never runs more than `limit` workers at once', async () => {
    let active = 0;
    let peak = 0;
    const items = Array.from({ length: 20 }, (_, i) => i);
    await mapWithConcurrency(items, 5, async (item) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return item;
    });
    expect(peak).toBeLessThanOrEqual(5);
    expect(peak).toBeGreaterThan(1);
  });

  it('processes every item exactly once', async () => {
    const items = Array.from({ length: 50 }, (_, i) => i);
    const seen = new Set<number>();
    const result = await mapWithConcurrency(items, 7, async (item) => {
      seen.add(item);
      return item * 2;
    });
    expect(seen.size).toBe(50);
    expect(result).toEqual(items.map((i) => i * 2));
  });

  it('handles an empty input list', async () => {
    const result = await mapWithConcurrency([], 5, async (x) => x);
    expect(result).toEqual([]);
  });

  it('rejects when a worker throws', async () => {
    await expect(
      mapWithConcurrency([1, 2, 3], 2, async (item) => {
        if (item === 2) throw new Error('boom');
        return item;
      }),
    ).rejects.toThrow('boom');
  });
});

describe('createLimiter', () => {
  function deferred() {
    let resolve!: () => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it('never runs more than the limit at once, and starts the rest in arrival order', async () => {
    const limit = createLimiter(2);
    const gates = [deferred(), deferred(), deferred(), deferred()];
    const started: number[] = [];
    let running = 0;
    let peak = 0;
    const all = gates.map((g, i) =>
      limit(async () => {
        started.push(i);
        peak = Math.max(peak, ++running);
        await g.promise;
        running--;
      }),
    );
    await Promise.resolve();
    expect(started).toEqual([0, 1]);
    gates[1].resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toEqual([0, 1, 2]);
    gates.forEach((g) => g.resolve());
    await Promise.all(all);
    expect(started).toEqual([0, 1, 2, 3]);
    expect(peak).toBe(2);
  });

  it('frees the slot of work that fails', async () => {
    const limit = createLimiter(1);
    const failing = limit(() => Promise.reject(new Error('boom')));
    await expect(failing).rejects.toThrow('boom');
    await expect(limit(async () => 'next')).resolves.toBe('next');
  });

  it('treats a limit below one as one', async () => {
    const limit = createLimiter(0);
    await expect(limit(async () => 'ran')).resolves.toBe('ran');
  });
});

describe('limitPerKey', () => {
  it('limits each key on its own and never holds one key up for another', async () => {
    const run = limitPerKey(2);
    const peak = new Map<string, number>();
    const running = new Map<string, number>();
    const releases: Array<() => void> = [];
    const work = (key: string) =>
      run(key, async () => {
        const now = (running.get(key) ?? 0) + 1;
        running.set(key, now);
        peak.set(key, Math.max(peak.get(key) ?? 0, now));
        await new Promise<void>((r) => releases.push(r));
        running.set(key, (running.get(key) ?? 1) - 1);
      });
    const all = ['a', 'a', 'a', 'b', 'b'].map(work);
    await new Promise((r) => setTimeout(r, 0));
    // Two of 'a' and both of 'b' started; the third 'a' waits
    expect(releases).toHaveLength(4);
    for (let next = releases.shift(); next; next = releases.shift()) {
      next();
      await new Promise((r) => setTimeout(r, 0));
    }
    await Promise.all(all);
    expect(peak.get('a')).toBe(2);
    expect(peak.get('b')).toBe(2);
  });
});
