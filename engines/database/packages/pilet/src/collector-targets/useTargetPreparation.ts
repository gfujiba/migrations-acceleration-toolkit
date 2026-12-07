/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { useCallback, useRef, useState } from 'react';
import {
  prepareTarget,
  rowsToPrepare,
  runWithConcurrency,
  type PrepareSteps,
  type RowUpdate,
  type TargetRow,
  type UserCreation,
} from '../collector-targets';

/**
 * Prepares the wizard's rows together, all at once: they are entered by hand,
 * so there are only as many as a person adds. Each row's progress is reported
 * through `onUpdate`. `run(false)` takes the rows not
 * tried yet; `run(true)` the failed ones as well. A run started while one is
 * going is ignored.
 */
export function useTargetPreparation<E>({
  rows,
  creationOf,
  steps,
  onUpdate,
}: {
  rows: TargetRow<E>[];
  /** How each row's collector user is made. */
  creationOf: (row: TargetRow<E>) => UserCreation;
  steps: PrepareSteps<E>;
  onUpdate: (key: string, change: RowUpdate<E>) => void;
}): { running: boolean; run: (retryFailed: boolean) => Promise<void> } {
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  // Read when a run starts, so it sees the rows as they are then.
  const latest = useRef({ rows, creationOf, steps, onUpdate });
  latest.current = { rows, creationOf, steps, onUpdate };

  const run = useCallback(async (retryFailed: boolean) => {
    if (runningRef.current) return;
    const current = latest.current;
    const targets = rowsToPrepare(current.rows).filter(
      (r) => retryFailed || r.status !== 'failed',
    );
    if (targets.length === 0) return;
    runningRef.current = true;
    setRunning(true);
    try {
      await runWithConcurrency(targets, targets.length, (row) =>
        prepareTarget(row, current.creationOf(row), current.steps, (change) =>
          current.onUpdate(row.key, change),
        ),
      );
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  }, []);

  return { running, run };
}
