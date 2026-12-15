/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, it, expect } from 'vitest';
import {
  INITIAL_STATE,
  newRow,
  wizardReducer,
  type WizardAction,
  type WizardState,
} from './OracleCollectorWizard';
import type { OracleEndpoint } from './oracle-collector/targets';

const endpoint = (over: Partial<OracleEndpoint> = {}): OracleEndpoint => ({
  host: 'host.docker.internal',
  port: 1521,
  connectType: 'SERVICE_NAME',
  connectValue: 'FREEPDB1',
  userScope: 'pdb',
  oracleVersion: '12c+',
  ...over,
});

const apply = (state: WizardState, ...actions: WizardAction[]) =>
  actions.reduce(wizardReducer, state);

describe('the Oracle collector wizard', () => {
  it('prepares every row again when the collector user changes', () => {
    const rows = [
      { ...newRow(endpoint()), status: 'ready' as const },
      { ...newRow(endpoint({ port: 1522 })), status: 'failed' as const },
    ];
    const state = apply(
      { ...INITIAL_STATE, rows },
      { type: 'SET_SETTINGS', change: { collectorPassword: 'changed' } },
    );

    expect(state.rows.map((r) => r.status)).toEqual(['idle', 'idle']);
  });

  it('prepares every row again when the method becomes per database, and when a row method changes', () => {
    const ready = { ...newRow(endpoint()), status: 'ready' as const };
    const toggled = apply(
      { ...INITIAL_STATE, rows: [ready] },
      { type: 'SET_SETTINGS', change: { creationPerRow: true } },
    );
    expect(toggled.rows[0].status).toBe('idle');

    const again = { ...toggled.rows[0], status: 'ready' as const };
    const edited = apply(
      { ...toggled, rows: [again] },
      { type: 'EDIT_ROW', key: again.key, change: { userCreation: 'manual' } },
    );
    expect(edited.rows[0]).toMatchObject({
      status: 'idle',
      userCreation: 'manual',
    });
  });

  it('keeps the rows ready when only the shared DBA credentials change', () => {
    const ready = { ...newRow(endpoint()), status: 'ready' as const };
    const state = apply(
      { ...INITIAL_STATE, rows: [ready] },
      { type: 'SET_SETTINGS', change: { dbaUsername: 'sys' } },
    );

    expect(state.settings.dbaUsername).toBe('sys');
    expect(state.rows[0].status).toBe('ready');
  });

  it('keeps cluster-name edits of same-named databases apart', () => {
    const state = apply(
      INITIAL_STATE,
      {
        type: 'SET_CLUSTER_NAME_EDIT',
        rowKey: 'conn-a:FREEPDB1',
        clusterName: 'a',
      },
      {
        type: 'SET_CLUSTER_NAME_EDIT',
        rowKey: 'conn-b:FREEPDB1',
        clusterName: 'b',
      },
    );

    expect(state.clusterNameEdits).toEqual({
      'conn-a:FREEPDB1': 'a',
      'conn-b:FREEPDB1': 'b',
    });
  });

  it('collects again from an empty list but keeps the shared settings', () => {
    const state = apply(
      { ...INITIAL_STATE, rows: [newRow(endpoint())] },
      { type: 'SET_SETTINGS', change: { collectorUsername: 'mat_md' } },
      { type: 'RESET' },
    );

    expect(state.rows).toEqual([]);
    expect(state.settings.collectorUsername).toBe('mat_md');
  });
});
