/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import os from 'node:os';
import { createLimiter } from '../utils/concurrency.js';
import {
  runSqlFile as runSqlFileUngated,
  runSqlInline as runSqlInlineUngated,
  type ISqlPlusResult,
} from './sqlplus-executor.js';

/**
 * Memory kept back for the engine's own Node processes (measured at about
 * 150 MB each, two of them) and whatever else shares the container.
 */
export const RESERVED_BYTES = 512 * 1024 * 1024;

/**
 * Memory allowed for one sqlplus. Measured at about 31 MB idle and 34 MB at
 * the peak of the database-level script; the collector scripts aggregate on
 * the Source and print one bounded line per database, so the size does not
 * grow with the data. Doubled for headroom.
 */
export const BYTES_PER_SQLPLUS = 64 * 1024 * 1024;

/** No more sqlplus than this at once, however much memory there is. */
export const MAX_SQLPLUS = 32;

/** Set to a positive integer to fix the number instead of deriving it. */
export const LIMIT_ENV = 'MAT_COLLECTOR_SQLPLUS_LIMIT';

export interface IMemoryReadings {
  /** `process.constrainedMemory()`: the cgroup limit, 0 or a huge number when there is none. */
  readonly constrainedMemory: number;
  /** `os.totalmem()`. */
  readonly totalMemory: number;
  /** The value of LIMIT_ENV, if set. */
  readonly override?: string;
}

/**
 * How many collector sqlplus may run at once in this engine. The memory
 * budget is the container's limit when it has one and the machine's memory
 * otherwise, so a self-hosted MAT whose engine container is given more
 * memory runs more at once without a code change.
 */
export function collectorSqlPlusLimit(readings: IMemoryReadings): number {
  const override = readings.override?.trim();
  if (override && /^\d+$/.test(override) && Number(override) > 0) {
    return Number(override);
  }
  const { constrainedMemory, totalMemory } = readings;
  const budget =
    constrainedMemory > 0 && constrainedMemory <= totalMemory
      ? constrainedMemory
      : totalMemory;
  const fits = Math.floor((budget - RESERVED_BYTES) / BYTES_PER_SQLPLUS);
  return Math.min(MAX_SQLPLUS, Math.max(1, fits));
}

function readMemory(): IMemoryReadings {
  return {
    constrainedMemory:
      typeof process.constrainedMemory === 'function'
        ? process.constrainedMemory()
        : 0,
    totalMemory: os.totalmem(),
    override: process.env[LIMIT_ENV],
  };
}

// One gate for the engine process, across every collection and preparation
// that is going on, since they all spawn into the same container.
let gate: (<T>(work: () => Promise<T>) => Promise<T>) | undefined;

// Set while the work running holds a slot, so that a sqlplus call made inside
// it uses that slot instead of waiting for a second one. Without this, work
// holding every slot would each wait for one more that none of them frees,
// and every collector call in the engine would hang with no timeout.
const holdingSlot = new AsyncLocalStorage<true>();

function withSlot<T>(work: () => Promise<T>): Promise<T> {
  if (holdingSlot.getStore()) return work();
  if (!gate) {
    const limit = collectorSqlPlusLimit(readMemory());
    console.log(`[OracleCollector] Up to ${limit} sqlplus at once`);
    gate = createLimiter(limit);
  }
  return gate(() => holdingSlot.run(true, work));
}

/**
 * Run `work` holding one slot for its whole length, so that waiting for the
 * slot happens before it starts rather than between its sqlplus calls. The
 * collector's calls inside it do not wait again. `work` must run its sqlplus
 * one at a time: calls made in parallel inside it would share the one slot.
 */
export function holdCollectorSqlPlusSlot<T>(
  work: () => Promise<T>,
): Promise<T> {
  return withSlot(work);
}

/**
 * `runSqlFile` for the collector: waits for a slot first. The migration tasks
 * call `sqlplus-executor` directly and never wait here.
 */
export function runSqlFile(
  ...args: Parameters<typeof runSqlFileUngated>
): Promise<ISqlPlusResult> {
  return withSlot(() => runSqlFileUngated(...args));
}

/** `runSqlInline` for the collector: waits for a slot first. */
export function runSqlInline(
  ...args: Parameters<typeof runSqlInlineUngated>
): Promise<ISqlPlusResult> {
  return withSlot(() => runSqlInlineUngated(...args));
}

/** @internal For tests: the next call derives the limit again. */
export function _resetCollectorSqlPlusGate(): void {
  gate = undefined;
}
