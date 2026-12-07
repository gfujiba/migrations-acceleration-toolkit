/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import ProgressBar from '@cloudscape-design/components/progress-bar';
import StatusIndicator from '@cloudscape-design/components/status-indicator';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import Table from '@cloudscape-design/components/table';
import Header from '@cloudscape-design/components/header';
import {
  useEngineDatabaseApi,
  createEngineDatabaseApiClient,
} from '../api-client';

interface CollectionConnectionState {
  connectionId: string;
  connectionName: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  currentPhase: string;
  currentTarget: string;
  errors: Array<{ code: string; message: string }>;
}

interface ProgressUpdate {
  status: 'pending' | 'running' | 'completed' | 'partial' | 'failed';
  progress: number;
  connections: CollectionConnectionState[];
}

interface ErrorRow {
  connectionName: string;
  code: string;
  message: string;
}

export interface CollectionProgressStepProps {
  engineUrl: string;
  migrationId: string;
  /** Every database on the collection's list, collected together. */
  connectionIds: string[];
  collectionToken: string | null;
  onCollectionTokenSet: (token: string) => void;
  onCollectionCompleted: () => void;
}

const CollectionProgressStep: React.FC<CollectionProgressStepProps> = ({
  engineUrl,
  migrationId,
  connectionIds,
  collectionToken,
  onCollectionTokenSet,
  onCollectionCompleted,
}) => {
  const { t } = useTranslation('engine-database');
  const api = useEngineDatabaseApi();

  const [progress, setProgress] = useState<ProgressUpdate>({
    status: 'pending',
    progress: 0,
    connections: [],
  });
  const startedRef = useRef(false);
  const completedNotifiedRef = useRef(false);

  // Recreate the tRPC client when the engine URL changes, so the subscription
  // never points at a stale engine after the user switches engines.
  const trpcClient = useMemo(
    () => createEngineDatabaseApiClient(engineUrl),
    [engineUrl],
  );

  const startMutation = useMutation(
    api.collector.sqlServer.startCollection.mutationOptions({}),
  );

  // Hold callbacks/mutation in refs so the effects below can depend only on
  // stable values (token, client) and won't re-run — or, worse, re-fire the
  // collection — when the parent passes new inline function references.
  const startMutateRef = useRef(startMutation.mutate);
  startMutateRef.current = startMutation.mutate;
  const onCollectionTokenSetRef = useRef(onCollectionTokenSet);
  onCollectionTokenSetRef.current = onCollectionTokenSet;
  const onCollectionCompletedRef = useRef(onCollectionCompleted);
  onCollectionCompletedRef.current = onCollectionCompleted;

  // Start collection exactly once. The lifted `collectionToken` prop is the
  // authoritative guard: it survives unmount/remount (StrictMode, Suspense),
  // unlike a ref. If a token already exists the collection was already started,
  // so we only subscribe. `startedRef` additionally blocks a same-mount double
  // invocation before the lifted state has propagated.
  // The list is read once, when the collection starts.
  const connectionIdsRef = useRef(connectionIds);
  connectionIdsRef.current = connectionIds;

  useEffect(() => {
    if (startedRef.current || collectionToken || connectionIds.length === 0)
      return;

    startedRef.current = true;
    const token = crypto.randomUUID();
    onCollectionTokenSetRef.current(token);
    startMutateRef.current({
      token,
      callback: `${engineUrl}/api/callback`,
      migrationId,
      connectionIds: connectionIdsRef.current,
    });
  }, [connectionIds.length, collectionToken, engineUrl, migrationId]);

  // Subscribe to progress updates via WebSocket. Depends only on the token and
  // the (URL-keyed) client, so an unstable parent callback can't churn the
  // subscription and drop progress events mid-collection.
  useEffect(() => {
    const token = collectionToken;
    if (!token) return;

    const subscription =
      trpcClient.collector.sqlServer.collectionProgress.subscribe(
        { token },
        {
          onData: (data) => {
            const update = data as ProgressUpdate;
            setProgress(update);
            if (
              (update.status === 'completed' ||
                update.status === 'partial' ||
                update.status === 'failed') &&
              !completedNotifiedRef.current
            ) {
              completedNotifiedRef.current = true;
              onCollectionCompletedRef.current();
            }
          },
          onError: (err) => {
            // Subscription errors are non-fatal; the subscription will retry
            void err;
          },
        },
      );

    return () => {
      subscription.unsubscribe();
    };
  }, [collectionToken, trpcClient]);

  const isRunning =
    progress.status === 'running' || progress.status === 'pending';
  const isCompleted = progress.status === 'completed';
  const isPartial = progress.status === 'partial';
  const isFailed = progress.status === 'failed';

  const allErrors: ErrorRow[] = progress.connections.flatMap((conn) =>
    conn.errors.map((err) => ({
      connectionName: conn.connectionName,
      code: err.code,
      message: err.message,
    })),
  );

  const activeConnection = progress.connections.find(
    (c) => c.status === 'running',
  );

  return (
    <SpaceBetween size="l">
      <ProgressBar
        status={
          isCompleted || isPartial
            ? 'success'
            : isFailed
              ? 'error'
              : 'in-progress'
        }
        value={progress.progress}
        label={t('sqlServerCollector.collection.progressLabel')}
        description={
          isRunning && activeConnection
            ? t('sqlServerCollector.collection.progressDescription', {
                phase: activeConnection.currentPhase,
                target: activeConnection.currentTarget,
              })
            : undefined
        }
        additionalInfo={t('sqlServerCollector.collection.progressInfo', {
          progress: Math.round(progress.progress),
        })}
      />

      {isRunning && activeConnection && (
        <Box>
          <StatusIndicator type="in-progress">
            {activeConnection.currentPhase} — {activeConnection.currentTarget}
          </StatusIndicator>
        </Box>
      )}

      {isCompleted && allErrors.length === 0 && (
        <Alert type="success">
          {t('sqlServerCollector.collection.completeSuccess')}
        </Alert>
      )}
      {isCompleted && allErrors.length > 0 && (
        <Alert
          type="warning"
          header={t('sqlServerCollector.collection.completeWithWarnings')}
        >
          {t('sqlServerCollector.collection.completeWithWarningsMessage', {
            errorCount: allErrors.length,
          })}
        </Alert>
      )}
      {isPartial && (
        <Alert type="warning" header={t('collector.collection.partialHeader')}>
          {t('collector.collection.partialMessage', {
            failed: progress.connections
              .filter((c) => c.status === 'failed')
              .map((c) => c.connectionName)
              .join(', '),
          })}
        </Alert>
      )}

      {progress.connections.length > 1 && (
        <Table
          header={
            <Header variant="h3" counter={`(${progress.connections.length})`}>
              {t('collector.collection.connectionsHeader')}
            </Header>
          }
          columnDefinitions={[
            {
              id: 'connection',
              header: t('sqlServerCollector.collection.connectionColumn'),
              cell: (item: CollectionConnectionState) => item.connectionName,
            },
            {
              id: 'status',
              header: t('collector.collection.statusColumn'),
              cell: (item: CollectionConnectionState) => (
                <StatusIndicator
                  type={
                    item.status === 'completed'
                      ? 'success'
                      : item.status === 'failed'
                        ? 'error'
                        : item.status === 'running'
                          ? 'in-progress'
                          : 'pending'
                  }
                >
                  {t(`collector.collection.status.${item.status}`)}
                </StatusIndicator>
              ),
            },
            {
              id: 'target',
              header: t('collector.collection.targetColumn'),
              cell: (item: CollectionConnectionState) =>
                item.status === 'running' ? item.currentTarget || '-' : '-',
            },
          ]}
          items={progress.connections}
          variant="embedded"
        />
      )}

      {isFailed && (
        <Alert type="error" header={t('sqlServerCollector.collection.failed')}>
          {t('sqlServerCollector.collection.failedMessage')}
        </Alert>
      )}

      {allErrors.length > 0 && (
        <Table
          header={
            <Header variant="h3">
              {t('sqlServerCollector.collection.errorsHeader')}
            </Header>
          }
          columnDefinitions={[
            {
              id: 'connection',
              header: t('sqlServerCollector.collection.connectionColumn'),
              cell: (item: ErrorRow) => item.connectionName,
            },
            {
              id: 'code',
              header: t('sqlServerCollector.collection.errorCodeColumn'),
              cell: (item: ErrorRow) => item.code,
            },
            {
              id: 'message',
              header: t('sqlServerCollector.collection.errorMessageColumn'),
              cell: (item: ErrorRow) => item.message,
            },
          ]}
          items={allErrors}
          variant="embedded"
        />
      )}
    </SpaceBetween>
  );
};

export default CollectionProgressStep;
