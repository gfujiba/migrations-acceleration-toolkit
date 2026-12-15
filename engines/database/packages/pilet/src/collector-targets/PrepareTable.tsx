/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import Header from '@cloudscape-design/components/header';
import SpaceBetween from '@cloudscape-design/components/space-between';
import StatusIndicator, {
  type StatusIndicatorProps,
} from '@cloudscape-design/components/status-indicator';
import Table from '@cloudscape-design/components/table';
import {
  PREPARING_STATUSES,
  type TargetRow,
  type TargetStatus,
} from '../collector-targets';

const INDICATOR: Record<TargetStatus, StatusIndicatorProps.Type> = {
  idle: 'pending',
  provisioning: 'in-progress',
  saving: 'in-progress',
  testing: 'in-progress',
  checking: 'in-progress',
  ready: 'success',
  failed: 'error',
};

export interface PrepareTableProps<E> {
  rows: TargetRow<E>[];
  nameOf: (row: TargetRow<E>) => string;
  running: boolean;
  onRetry: () => void;
  onToggleExclude: (key: string) => void;
  /** Shown above the table, e.g. why Next is refused. */
  errorText?: string;
}

/**
 * Every database's preparation, run together: its status as it goes, why it
 * failed, and a way to leave it out. Failed rows are fixed in the previous
 * step, or retried here once their cause is fixed outside MAT.
 */
function PrepareTable<E>({
  rows,
  nameOf,
  running,
  onRetry,
  onToggleExclude,
  errorText,
}: PrepareTableProps<E>): React.ReactElement {
  const { t } = useTranslation('engine-database');
  const included = rows.filter((r) => !r.excluded);
  const ready = included.filter((r) => r.status === 'ready').length;
  const failed = included.filter((r) => r.status === 'failed').length;

  return (
    <SpaceBetween size="m">
      {errorText && <Alert type="error">{errorText}</Alert>}
      {!running && failed > 0 && (
        <Alert type="warning" header={t('collector.prepare.someFailed')}>
          {t('collector.prepare.someFailedMessage', { ready, failed })}
        </Alert>
      )}
      {!running && failed === 0 && ready > 0 && ready === included.length && (
        <Alert type="success">{t('collector.prepare.allReady')}</Alert>
      )}
      <Table
        header={
          <Header
            variant="h3"
            counter={`(${ready}/${included.length})`}
            actions={
              <Button
                iconName="refresh"
                disabled={running || failed === 0}
                onClick={onRetry}
              >
                {t('collector.prepare.retry')}
              </Button>
            }
          >
            {t('collector.prepare.header')}
          </Header>
        }
        trackBy="key"
        columnDefinitions={[
          {
            id: 'name',
            header: t('collector.targets.nameColumn'),
            cell: (row) => (
              <Box color={row.excluded ? 'text-status-inactive' : undefined}>
                {nameOf(row)}
              </Box>
            ),
          },
          {
            id: 'status',
            header: t('collector.prepare.statusColumn'),
            cell: (row) =>
              row.excluded ? (
                <StatusIndicator type="stopped">
                  {t('collector.prepare.status.excluded')}
                </StatusIndicator>
              ) : (
                <StatusIndicator type={INDICATOR[row.status]}>
                  {t(`collector.prepare.status.${row.status}`)}
                </StatusIndicator>
              ),
          },
          {
            id: 'error',
            header: t('collector.prepare.errorColumn'),
            cell: (row) => (row.excluded ? '-' : row.error || '-'),
          },
          {
            id: 'exclude',
            header: '',
            cell: (row) => (
              <Button
                variant="inline-link"
                disabled={PREPARING_STATUSES.has(row.status)}
                onClick={() => onToggleExclude(row.key)}
              >
                {row.excluded
                  ? t('collector.prepare.include')
                  : t('collector.prepare.exclude')}
              </Button>
            ),
          },
        ]}
        items={rows}
        variant="embedded"
        wrapLines
      />
    </SpaceBetween>
  );
}

export default PrepareTable;
