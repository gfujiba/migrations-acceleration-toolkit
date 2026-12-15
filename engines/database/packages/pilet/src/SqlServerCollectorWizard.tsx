/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import React, {
  useReducer,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  QueryClient,
  QueryClientProvider,
  useMutation,
} from '@tanstack/react-query';
import Wizard from '@cloudscape-design/components/wizard';
import {
  EngineDatabaseApiContext,
  createEngineDatabaseApiClient,
  useEngineDatabaseApi,
} from './api-client';
import {
  AWS_REGIONS,
  buildImportCsv,
  findIdentifierConflicts,
  type CollectionCsv,
  type RegionOption,
} from './collector-csv';
import {
  creationFor,
  isRowAction,
  newTargetRow,
  readyConnectionIds,
  reduceRows,
  resetRows,
  type RowAction,
  type RowUpdate,
} from './collector-targets';
import PrepareTable from './collector-targets/PrepareTable';
import { useTargetPreparation } from './collector-targets/useTargetPreparation';
import TargetsStep from './sqlserver-collector/TargetsStep';
import CollectionProgressStep from './sqlserver-collector/CollectionProgressStep';
import ReviewImportStep from './sqlserver-collector/ReviewImportStep';
import {
  DEFAULT_SQLSERVER_SETTINGS,
  emptyEndpoint,
  nameOf,
  sameDatabase,
  sqlServerSteps,
  targetProblems,
  type SqlServerEndpoint,
  type SqlServerRow,
  type SqlServerTargetSettings,
} from './sqlserver-collector/targets';

/** The column a SQL Server collection names each server by. */
const SERVER_NAME_COLUMN = 'Server Name';

// ─── State ──────────────────────────────────────────────────────────────────

const STEP_TARGETS = 0;
const STEP_PREPARE = 1;
const STEP_COLLECT = 2;
const STEP_REVIEW = 3;

export interface WizardState {
  activeStep: number;
  settings: SqlServerTargetSettings;
  rows: SqlServerRow[];
  collectionToken: string | null;
  collectionCompleted: boolean;
  collectedCsv: CollectionCsv | null;
  collectedCsvError: string | null;
  targetRegion: RegionOption;
  importCompleted: boolean;
}

export type WizardAction =
  | RowAction<SqlServerEndpoint>
  | { type: 'SET_STEP'; step: number }
  | { type: 'SET_SETTINGS'; change: Partial<SqlServerTargetSettings> }
  | { type: 'SET_COLLECTION_TOKEN'; collectionToken: string }
  | { type: 'SET_COLLECTION_COMPLETED' }
  | { type: 'SET_COLLECTED_CSV'; collectedCsv: CollectionCsv }
  | { type: 'SET_COLLECTED_CSV_ERROR'; collectedCsvError: string }
  | { type: 'SET_TARGET_REGION'; targetRegion: RegionOption }
  | { type: 'SET_IMPORT_COMPLETED' }
  | { type: 'RESET' };

const newRow = newTargetRow<SqlServerEndpoint>;

export const INITIAL_STATE: WizardState = {
  activeStep: STEP_TARGETS,
  settings: DEFAULT_SQLSERVER_SETTINGS,
  rows: [],
  collectionToken: null,
  collectionCompleted: false,
  collectedCsv: null,
  collectedCsvError: null,
  targetRegion: AWS_REGIONS[0],
  importCompleted: false,
};

/** Settings whose change means every new row must be prepared again. */
const SETTINGS_THAT_RESET_ROWS: ReadonlyArray<keyof SqlServerTargetSettings> = [
  'collectorUsername',
  'collectorPassword',
  'userCreation',
  'creationPerRow',
  'encrypt',
  'trustServerCertificate',
];

export function wizardReducer(
  state: WizardState,
  action: WizardAction,
): WizardState {
  if (isRowAction<SqlServerEndpoint>(action)) {
    return {
      ...state,
      rows: reduceRows(state.rows, action, sameDatabase, (e) => !!e.host),
    };
  }
  switch (action.type) {
    case 'SET_STEP':
      return { ...state, activeStep: action.step };
    case 'SET_SETTINGS': {
      const resetsRows = SETTINGS_THAT_RESET_ROWS.some(
        (k) => k in action.change,
      );
      return {
        ...state,
        settings: { ...state.settings, ...action.change },
        rows: resetsRows ? resetRows(state.rows) : state.rows,
      };
    }
    case 'SET_COLLECTION_TOKEN':
      return { ...state, collectionToken: action.collectionToken };
    case 'SET_COLLECTION_COMPLETED':
      return { ...state, collectionCompleted: true };
    case 'SET_COLLECTED_CSV':
      return { ...state, collectedCsv: action.collectedCsv };
    case 'SET_COLLECTED_CSV_ERROR':
      return { ...state, collectedCsvError: action.collectedCsvError };
    case 'SET_TARGET_REGION':
      return { ...state, targetRegion: action.targetRegion };
    case 'SET_IMPORT_COMPLETED':
      return { ...state, importCompleted: true };
    case 'RESET':
      // Collecting again keeps the shared settings, not the rows.
      return { ...INITIAL_STATE, settings: state.settings };
    default:
      return state;
  }
}

// ─── Prepare step ────────────────────────────────────────────────────────────

/** Prepares the rows not tried yet as soon as it is shown. */
const PrepareStep: React.FC<{
  rows: SqlServerRow[];
  running: boolean;
  run: (retryFailed: boolean) => Promise<void>;
  onToggleExclude: (key: string) => void;
  errorText?: string;
}> = ({ rows, running, run, onToggleExclude, errorText }) => {
  useEffect(() => {
    void run(false);
  }, [run]);
  return (
    <PrepareTable
      rows={rows}
      nameOf={(row) => nameOf(row.endpoint)}
      running={running}
      onRetry={() => void run(true)}
      onToggleExclude={onToggleExclude}
      errorText={errorText}
    />
  );
};

// ─── Wizard Content ─────────────────────────────────────────────────────────

interface WizardContentProps {
  token: string;
  engineUrl: string;
  migrationId: string;
  client: ReturnType<typeof createEngineDatabaseApiClient>;
  onComplete: () => void;
  onCancel: () => void;
}

const WizardContent: React.FC<WizardContentProps> = ({
  token,
  engineUrl,
  migrationId,
  client,
  onComplete,
  onCancel,
}) => {
  const { t } = useTranslation('engine-database');
  const api = useEngineDatabaseApi();
  const [state, dispatch] = useReducer(wizardReducer, INITIAL_STATE);
  const [navigationAttempted, setNavigationAttempted] = useState(false);

  const uploadMutation = useMutation(
    api.discovery.uploadCsv.mutationOptions({
      onSuccess: () => dispatch({ type: 'SET_IMPORT_COMPLETED' }),
    }),
  );

  // ─── Preparation ──────────────────────────────────────────────────────────

  const steps = useMemo(
    () => sqlServerSteps(client, state.settings),
    [client, state.settings],
  );
  const handlePatchRow = useCallback(
    (key: string, change: RowUpdate<SqlServerEndpoint>) =>
      dispatch({ type: 'PATCH_ROW', key, change }),
    [],
  );
  const { running, run } = useTargetPreparation({
    rows: state.rows,
    creationOf: (row) =>
      creationFor(
        row,
        state.settings.userCreation,
        state.settings.creationPerRow,
      ),
    steps,
    onUpdate: handlePatchRow,
  });

  const problems = useMemo(
    () => targetProblems(state.rows, state.settings),
    [state.rows, state.settings],
  );
  const readyIds = useMemo(() => readyConnectionIds(state.rows), [state.rows]);

  // Two servers of the same name in one collection: the import would keep
  // only the first. A clash with one already in the inventory is left to the
  // import, which keeps the existing one and says so.
  const identifierConflicts = useMemo(
    () =>
      findIdentifierConflicts({
        rows: state.collectedCsv?.rows ?? [],
        idColumn: SERVER_NAME_COLUMN,
      }),
    [state.collectedCsv],
  );

  // ─── Navigation ───────────────────────────────────────────────────────────

  const isStepComplete = useCallback(
    (stepIndex: number): boolean => {
      switch (stepIndex) {
        case STEP_TARGETS:
          return problems.length === 0;
        case STEP_PREPARE:
          return !running && readyIds.length > 0;
        case STEP_COLLECT:
          return state.collectionCompleted;
        case STEP_REVIEW:
          return true;
        default:
          return false;
      }
    },
    [problems, running, readyIds, state.collectionCompleted],
  );

  const handleNavigate = useCallback(
    ({
      detail,
    }: {
      detail: { requestedStepIndex: number; reason: string };
    }) => {
      const { requestedStepIndex } = detail;
      if (requestedStepIndex < state.activeStep) {
        setNavigationAttempted(false);
        dispatch({ type: 'SET_STEP', step: requestedStepIndex });
        return;
      }
      for (let i = state.activeStep; i < requestedStepIndex; i++) {
        if (!isStepComplete(i)) {
          setNavigationAttempted(true);
          return;
        }
      }
      setNavigationAttempted(false);
      dispatch({ type: 'SET_STEP', step: requestedStepIndex });
    },
    [state.activeStep, isStepComplete],
  );

  // ─── Row callbacks ────────────────────────────────────────────────────────

  const handleAddEmpty = useCallback(() => {
    const last = state.rows[state.rows.length - 1];
    dispatch({
      type: 'ADD_ROWS',
      rows: [newRow(emptyEndpoint(last?.endpoint.port ?? 1433))],
    });
  }, [state.rows]);

  // ─── Import / submit ──────────────────────────────────────────────────────

  const importPending =
    state.activeStep === STEP_REVIEW &&
    !state.importCompleted &&
    !!state.collectedCsv &&
    state.collectedCsv.rows.length > 0;

  const awaitingCollectedCsv =
    state.activeStep === STEP_REVIEW &&
    state.collectionCompleted &&
    !state.collectedCsv &&
    !state.collectedCsvError;

  const [importBlocked, setImportBlocked] = useState(false);

  const handleSubmit = useCallback(() => {
    if (!importPending || !state.collectedCsv) {
      onComplete();
      return;
    }
    if (identifierConflicts.size > 0) {
      setImportBlocked(true);
      return;
    }
    setImportBlocked(false);

    // Merge: the servers already in the inventory, from an earlier
    // collection, stay there.
    uploadMutation.mutate({
      token,
      csvContent: buildImportCsv({
        csv: state.collectedCsv,
        targetRegion: state.targetRegion.value,
      }),
      fileName: `sqlserver-collection-${state.collectionToken}.csv`,
      comment: `SQL Server Data Collector auto-import (collection: ${state.collectionToken})`,
      mode: 'merge',
    });
  }, [
    importPending,
    identifierConflicts,
    state.collectedCsv,
    state.targetRegion,
    state.collectionToken,
    token,
    uploadMutation,
    onComplete,
  ]);

  // ─── Render ───────────────────────────────────────────────────────────────

  return (
    <Wizard
      i18nStrings={{
        stepNumberLabel: (stepNumber) =>
          t('sqlServerCollector.wizard.stepNumberLabel', { stepNumber }),
        collapsedStepsLabel: (stepNumber, stepsCount) =>
          t('sqlServerCollector.wizard.collapsedStepsLabel', {
            stepNumber,
            stepsCount,
          }),
        cancelButton: t('common.cancel'),
        previousButton: t('sqlServerCollector.wizard.previousButton'),
        nextButton: t('sqlServerCollector.wizard.nextButton'),
        optional: t('sqlServerCollector.wizard.optional'),
      }}
      submitButtonText={
        importPending
          ? t('sqlServerCollector.review.importButton')
          : t('sqlServerCollector.wizard.submitButton')
      }
      isLoadingNextStep={uploadMutation.isPending || awaitingCollectedCsv}
      onNavigate={handleNavigate}
      onCancel={onCancel}
      onSubmit={handleSubmit}
      activeStepIndex={state.activeStep}
      steps={[
        {
          title: t('collector.targets.stepTitle'),
          description: t('collector.targets.stepDescription'),
          content: (
            <TargetsStep
              client={client}
              settings={state.settings}
              rows={state.rows}
              problems={navigationAttempted ? problems : []}
              onSettingsChange={(change) =>
                dispatch({ type: 'SET_SETTINGS', change })
              }
              onAddEmpty={handleAddEmpty}
              onRowChange={(key, change) =>
                dispatch({ type: 'EDIT_ROW', key, change })
              }
              onRemove={(key) => dispatch({ type: 'REMOVE_ROW', key })}
            />
          ),
        },
        {
          title: t('collector.prepare.stepTitle'),
          description: t('collector.prepare.stepDescription'),
          content: (
            <PrepareStep
              rows={state.rows}
              running={running}
              run={run}
              onToggleExclude={(key) =>
                dispatch({ type: 'TOGGLE_EXCLUDE', key })
              }
              errorText={
                navigationAttempted && !running && readyIds.length === 0
                  ? t('collector.prepare.noneReady')
                  : undefined
              }
            />
          ),
        },
        {
          title: t('sqlServerCollector.steps.collection'),
          description: t('sqlServerCollector.stepDescriptions.collection'),
          content: (
            <CollectionProgressStep
              engineUrl={engineUrl}
              migrationId={migrationId}
              connectionIds={readyIds}
              collectionToken={state.collectionToken}
              onCollectionTokenSet={(collectionToken) =>
                dispatch({ type: 'SET_COLLECTION_TOKEN', collectionToken })
              }
              onCollectionCompleted={() =>
                dispatch({ type: 'SET_COLLECTION_COMPLETED' })
              }
            />
          ),
        },
        {
          title: t('sqlServerCollector.steps.reviewImport'),
          description: t('sqlServerCollector.stepDescriptions.reviewImport'),
          content: (
            <ReviewImportStep
              engineUrl={engineUrl}
              collectionToken={state.collectionToken}
              collectedCsv={state.collectedCsv}
              collectedCsvError={state.collectedCsvError}
              targetRegion={state.targetRegion}
              importCompleted={state.importCompleted}
              importError={uploadMutation.error?.message ?? null}
              importWarnings={uploadMutation.data?.warnings ?? null}
              importCounts={
                uploadMutation.data
                  ? {
                      added: uploadMutation.data.addedCount,
                      updated: uploadMutation.data.updatedCount,
                    }
                  : null
              }
              duplicateServers={[...identifierConflicts.values()].map(
                (c) => c.other,
              )}
              importBlocked={importBlocked && identifierConflicts.size > 0}
              onCollectedCsvLoaded={(collectedCsv) =>
                dispatch({ type: 'SET_COLLECTED_CSV', collectedCsv })
              }
              onCollectedCsvError={(collectedCsvError) =>
                dispatch({ type: 'SET_COLLECTED_CSV_ERROR', collectedCsvError })
              }
              onTargetRegionChange={(targetRegion) =>
                dispatch({ type: 'SET_TARGET_REGION', targetRegion })
              }
              onCollectAgain={() => dispatch({ type: 'RESET' })}
            />
          ),
        },
      ]}
    />
  );
};

// ─── Outer wrapper with providers ───────────────────────────────────────────

interface SqlServerCollectorWizardProps {
  token: string;
  engineUrl: string;
  migrationId: string;
  onComplete: () => void;
  onCancel: () => void;
}

const SqlServerCollectorWizard: React.FC<SqlServerCollectorWizardProps> = (
  props,
) => {
  const queryClient = useMemo(() => new QueryClient(), []);
  const trpcClient = useMemo(
    () => createEngineDatabaseApiClient(props.engineUrl),
    [props.engineUrl],
  );

  return (
    <QueryClientProvider client={queryClient}>
      <EngineDatabaseApiContext.TRPCProvider
        trpcClient={trpcClient}
        queryClient={queryClient}
      >
        <WizardContent {...props} client={trpcClient} />
      </EngineDatabaseApiContext.TRPCProvider>
    </QueryClientProvider>
  );
};

export default SqlServerCollectorWizard;
