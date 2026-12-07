/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Map over items applying an async worker, running at most `limit` workers
 * concurrently. Results are returned in the same order as the input.
 *
 * Used to bound the fan-out of a mass assessment: assessing every record with
 * an unbounded `Promise.all` fires dozens of simultaneous credential
 * resolutions and RDS/EC2 describe calls, which throttles IMDS and produces
 * spurious `Could not load credentials from any providers` failures. A small
 * pool keeps that pressure bounded while still parallelising the work.
 *
 * A worker that rejects rejects the whole call (matching `Promise.all`
 * semantics); callers that need per-item error handling should catch inside
 * the worker.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const effectiveLimit = Math.max(1, Math.min(limit, items.length));
  let nextIndex = 0;

  async function runOne(): Promise<void> {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: effectiveLimit }, () => runOne()));

  return results;
}

/**
 * Runs each piece of work only once the earlier work with the same key has
 * settled, so that read-change-write steps on one file never overlap. A
 * failure does not hold up the work queued behind it.
 */
export function oneAtATimePerKey(): <T>(
  key: string,
  work: () => Promise<T>,
) => Promise<T> {
  const tails = new Map<string, Promise<unknown>>();
  return async (key, work) => {
    const run = (tails.get(key) ?? Promise.resolve())
      .catch(() => undefined)
      .then(work);
    tails.set(key, run);
    try {
      return await run;
    } finally {
      if (tails.get(key) === run) tails.delete(key);
    }
  };
}

/**
 * A gate that lets at most `limit` pieces of work with the same key run at
 * once, in the order they arrived; work under different keys never waits for
 * each other. Work that ends hands its slot straight to the next in line, so
 * a newcomer never slips in ahead of one already waiting. A failure frees its
 * slot like a success does.
 */
export function limitPerKey(
  limit: number,
): <T>(key: string, work: () => Promise<T>) => Promise<T> {
  const max = Math.max(1, Math.floor(limit));
  const keys = new Map<
    string,
    { running: number; waiting: Array<() => void> }
  >();
  return async (key, work) => {
    let state = keys.get(key);
    if (!state) {
      state = { running: 0, waiting: [] };
      keys.set(key, state);
    }
    const slot = state;
    if (slot.running < max) slot.running++;
    else await new Promise<void>((resolve) => slot.waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = slot.waiting.shift();
      if (next) next();
      else if (--slot.running === 0) keys.delete(key);
    }
  };
}

/** `limitPerKey` with one key: at most `limit` pieces of work at once. */
export function createLimiter(
  limit: number,
): <T>(work: () => Promise<T>) => Promise<T> {
  const run = limitPerKey(limit);
  return (work) => run('', work);
}
