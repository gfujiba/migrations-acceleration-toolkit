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
  useQuery,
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
  type ExistingDatabase,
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
import TargetsStep from './oracle-collector/TargetsStep';
import CollectionProgressStep from './oracle-collector/CollectionProgressStep';
import ReviewImportStep from './oracle-collector/ReviewImportStep';
import {
  DEFAULT_ORACLE_SETTINGS,
  emptyEndpoint,
  nameOf,
  oracleSteps,
  sameDatabase,
  targetProblems,
  type OracleEndpoint,
  type OracleRow,
  type OracleTargetSettings,
} from './oracle-collector/targets';

// ─── State ──────────────────────────────────────────────────────────────────

const STEP_TARGETS = 0;
const STEP_PREPARE = 1;
const STEP_COLLECT = 2;
const STEP_REVIEW = 3;

export interface WizardState {
  activeStep: number;
  settings: OracleTargetSettings;
  rows: OracleRow[];
  collectionToken: string | null;
  collectionCompleted: boolean;
  collectedCsv: CollectionCsv | null;
  collectedCsvError: string | null;
  /** Keyed by `rowKeyOf`, so two instances' same-named databases stay apart. */
  clusterNameEdits: Record<string, string>;
  /** Database Identifier renames keyed by `rowKeyOf`. */
  dbIdentifierEdits: Record<string, string>;
  targetRegion: RegionOption;
  importCompleted: boolean;
}

export type WizardAction =
  | RowAction<OracleEndpoint>
  | { type: 'SET_STEP'; step: number }
  | { type: 'SET_SETTINGS'; change: Partial<OracleTargetSettings> }
  | { type: 'SET_COLLECTION_TOKEN'; collectionToken: string }
  | { type: 'SET_COLLECTION_COMPLETED' }
  | { type: 'SET_COLLECTED_CSV'; collectedCsv: CollectionCsv }
  | { type: 'SET_COLLECTED_CSV_ERROR'; collectedCsvError: string }
  | { type: 'SET_CLUSTER_NAME_EDIT'; rowKey: string; clusterName: string }
  | { type: 'SET_DB_IDENTIFIER_EDIT'; rowKey: string; dbIdentifier: string }
  | { type: 'SET_TARGET_REGION'; targetRegion: RegionOption }
  | { type: 'SET_IMPORT_COMPLETED' }
  | { type: 'RESET' };

export const newRow = newTargetRow<OracleEndpoint>;

export const INITIAL_STATE: WizardState = {
  activeStep: STEP_TARGETS,
  settings: DEFAULT_ORACLE_SETTINGS,
  rows: [],
  collectionToken: null,
  collectionCompleted: false,
  collectedCsv: null,
  collectedCsvError: null,
  clusterNameEdits: {},
  dbIdentifierEdits: {},
  targetRegion: AWS_REGIONS[0],
  importCompleted: false,
};

/** Settings whose change means every new row must be prepared again. */
const SETTINGS_THAT_RESET_ROWS: ReadonlyArray<keyof OracleTargetSettings> = [
  'collectorUsername',
  'collectorPassword',
  'userCreation',
  'creationPerRow',
  'skipPdbDiscovery',
];

export function wizardReducer(
  state: WizardState,
  action: WizardAction,
): WizardState {
  if (isRowAction<OracleEndpoint>(action)) {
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
    case 'SET_CLUSTER_NAME_EDIT':
      return {
        ...state,
        clusterNameEdits: {
          ...state.clusterNameEdits,
          [action.rowKey]: action.clusterName,
        },
      };
    case 'SET_DB_IDENTIFIER_EDIT':
      return {
        ...state,
        dbIdentifierEdits: {
          ...state.dbIdentifierEdits,
          [action.rowKey]: action.dbIdentifier,
        },
      };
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
  rows: OracleRow[];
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
    () => oracleSteps(client, state.settings),
    [client, state.settings],
  );
  const handlePatchRow = useCallback(
    (key: string, change: RowUpdate<OracleEndpoint>) =>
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

  // ─── Review: clashes with the inventory ───────────────────────────────────

  // The databases already in the inventory, so the review step can flag a
  // collected one that would clash with a different database of the same
  // name. An inventory with nothing uploaded yet has none.
  const inventoryQuery = useQuery({
    ...api.discovery.getInventory.queryOptions({ token }),
    enabled: state.activeStep === STEP_REVIEW,
    retry: false,
  });
  const existingDatabases: ExistingDatabase[] = useMemo(
    () =>
      (inventoryQuery.data?.records ?? []).map((r) => ({
        dbIdentifier: r.dbIdentifier,
        sourceHost: typeof r.sourceHost === 'string' ? r.sourceHost : undefined,
        sourcePort: typeof r.sourcePort === 'number' ? r.sourcePort : undefined,
        cdbName: typeof r.cdbName === 'string' ? r.cdbName : undefined,
      })),
    [inventoryQuery.data],
  );
  const identifierConflicts = useMemo(
    () =>
      findIdentifierConflicts({
        rows: state.collectedCsv?.rows ?? [],
        dbIdentifierEdits: state.dbIdentifierEdits,
        existing: existingDatabases,
      }),
    [state.collectedCsv, state.dbIdentifierEdits, existingDatabases],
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
    // A new row starts on the port of the one above it, the usual case for
    // several databases on one listener.
    const last = state.rows[state.rows.length - 1];
    dispatch({
      type: 'ADD_ROWS',
      rows: [newRow(emptyEndpoint(last?.endpoint.port ?? 1521))],
    });
  }, [state.rows]);

  // ─── Import / submit ──────────────────────────────────────────────────────

  // The review step's footer button is the only import trigger, so finishing
  // the wizard imports the collected records first and only navigates away
  // once they are in the Discovery inventory.
  const importPending =
    state.activeStep === STEP_REVIEW &&
    !state.importCompleted &&
    !!state.collectedCsv &&
    state.collectedCsv.rows.length > 0;

  // Keep the footer button busy until the collected CSV has arrived, otherwise
  // it would read "Done" and finish without importing anything. A download
  // failure releases it so the user is not trapped on the step.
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
    // A clashing identifier would be refused by the import; have it renamed
    // first rather than lose the database.
    if (identifierConflicts.size > 0) {
      setImportBlocked(true);
      return;
    }
    setImportBlocked(false);

    // Merge: the databases already in the inventory, from an earlier
    // collection or another instance, stay there.
    uploadMutation.mutate({
      token,
      csvContent: buildImportCsv({
        csv: state.collectedCsv,
        targetRegion: state.targetRegion.value,
        clusterNameEdits: state.clusterNameEdits,
        dbIdentifierEdits: state.dbIdentifierEdits,
      }),
      fileName: `oracle-collection-${state.collectionToken}.csv`,
      comment: `Oracle Data Collector auto-import (collection: ${state.collectionToken})`,
      mode: 'merge',
    });
  }, [
    importPending,
    identifierConflicts,
    state.collectedCsv,
    state.targetRegion,
    state.clusterNameEdits,
    state.dbIdentifierEdits,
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
          t('oracleCollector.wizard.stepNumberLabel', { stepNumber }),
        collapsedStepsLabel: (stepNumber, stepsCount) =>
          t('oracleCollector.wizard.collapsedStepsLabel', {
            stepNumber,
            stepsCount,
          }),
        cancelButton: t('common.cancel'),
        previousButton: t('oracleCollector.wizard.previousButton'),
        nextButton: t('oracleCollector.wizard.nextButton'),
        optional: t('oracleCollector.wizard.optional'),
      }}
      submitButtonText={
        importPending
          ? t('oracleCollector.review.importButton')
          : t('oracleCollector.wizard.submitButton')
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
          title: t('oracleCollector.steps.collection'),
          description: t('oracleCollector.stepDescriptions.collection'),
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
          title: t('oracleCollector.steps.reviewImport'),
          description: t('oracleCollector.stepDescriptions.reviewImport'),
          content: (
            <ReviewImportStep
              engineUrl={engineUrl}
              collectionToken={state.collectionToken}
              collectedCsv={state.collectedCsv}
              collectedCsvError={state.collectedCsvError}
              clusterNameEdits={state.clusterNameEdits}
              dbIdentifierEdits={state.dbIdentifierEdits}
              identifierConflicts={identifierConflicts}
              importBlocked={importBlocked && identifierConflicts.size > 0}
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
              onCollectedCsvLoaded={(collectedCsv) =>
                dispatch({ type: 'SET_COLLECTED_CSV', collectedCsv })
              }
              onCollectedCsvError={(collectedCsvError) =>
                dispatch({ type: 'SET_COLLECTED_CSV_ERROR', collectedCsvError })
              }
              onClusterNameChange={(rowKey, clusterName) =>
                dispatch({ type: 'SET_CLUSTER_NAME_EDIT', rowKey, clusterName })
              }
              onDbIdentifierChange={(rowKey, dbIdentifier) =>
                dispatch({
                  type: 'SET_DB_IDENTIFIER_EDIT',
                  rowKey,
                  dbIdentifier,
                })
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

interface OracleCollectorWizardProps {
  token: string;
  engineUrl: string;
  migrationId: string;
  onComplete: () => void;
  onCancel: () => void;
}

const OracleCollectorWizard: React.FC<OracleCollectorWizardProps> = (props) => {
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

export default OracleCollectorWizard;
