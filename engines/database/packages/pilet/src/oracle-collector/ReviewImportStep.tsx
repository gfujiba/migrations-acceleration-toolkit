/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import React, { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Table from '@cloudscape-design/components/table';
import Header from '@cloudscape-design/components/header';
import Alert from '@cloudscape-design/components/alert';
import Button from '@cloudscape-design/components/button';
import Box from '@cloudscape-design/components/box';
import Container from '@cloudscape-design/components/container';
import Select from '@cloudscape-design/components/select';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import StatusIndicator from '@cloudscape-design/components/status-indicator';
import ColumnLayout from '@cloudscape-design/components/column-layout';
import {
  AWS_REGIONS,
  parseCsv,
  rowKeyOf,
  placeOfRow,
  suggestIdentifier,
  type CollectionCsv,
  type CsvRow,
  type IdentifierConflict,
  type RegionOption,
} from '../collector-csv';
import UploadResultAlerts from '../UploadResultAlerts';

// ─── Component ────────────────────────────────────────────────────────────────

export interface ReviewImportStepProps {
  engineUrl: string;
  collectionToken: string | null;
  collectedCsv: CollectionCsv | null;
  collectedCsvError: string | null;
  /** Keyed by `rowKeyOf`. */
  clusterNameEdits: Record<string, string>;
  /** Database Identifier renames keyed by `rowKeyOf`. */
  dbIdentifierEdits: Record<string, string>;
  /** Rows, by `rowKeyOf`, whose identifier the import would refuse. */
  identifierConflicts: Map<string, IdentifierConflict>;
  /** The import was tried with a clash left: say so beside the table. */
  importBlocked: boolean;
  targetRegion: RegionOption;
  importCompleted: boolean;
  importError: string | null;
  /** Rows the import left out, with why; the rest were imported. */
  importWarnings?: string[] | null;
  /** How many databases the import added and updated. */
  importCounts: { added: number; updated: number } | null;
  onCollectedCsvLoaded: (collectedCsv: CollectionCsv) => void;
  onCollectedCsvError: (message: string) => void;
  onClusterNameChange: (rowKey: string, clusterName: string) => void;
  onDbIdentifierChange: (rowKey: string, dbIdentifier: string) => void;
  onTargetRegionChange: (targetRegion: RegionOption) => void;
  onCollectAgain: () => void;
}

/**
 * Final collector step. The import itself is owned by the wizard so that its
 * footer button is the single action that imports the collected records and
 * then finishes — this step only renders the review UI and reports the
 * downloaded CSV and the user's edits upwards.
 */
const ReviewImportStep: React.FC<ReviewImportStepProps> = ({
  engineUrl,
  collectionToken,
  collectedCsv,
  collectedCsvError,
  clusterNameEdits,
  dbIdentifierEdits,
  identifierConflicts,
  importBlocked,
  targetRegion,
  importCompleted,
  importError,
  importWarnings,
  importCounts,
  onCollectedCsvLoaded,
  onCollectedCsvError,
  onClusterNameChange,
  onDbIdentifierChange,
  onTargetRegionChange,
  onCollectAgain,
}) => {
  const { t } = useTranslation('engine-database');

  const csvUrl = collectionToken
    ? `${engineUrl}/api/downloads/oracle-collection/${collectionToken}/collection.csv`
    : null;

  // Fetch CSV data on mount
  useEffect(() => {
    if (!csvUrl || collectedCsv || collectedCsvError) return;

    fetch(csvUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      })
      .then((content) => {
        onCollectedCsvLoaded(parseCsv(content));
      })
      .catch((err) => {
        onCollectedCsvError(err instanceof Error ? err.message : String(err));
      });
  }, [
    csvUrl,
    collectedCsv,
    collectedCsvError,
    onCollectedCsvLoaded,
    onCollectedCsvError,
  ]);

  // ─── Completion screen ────────────────────────────────────────────────────

  if (importCompleted) {
    return (
      <SpaceBetween size="l">
        <Alert
          type="success"
          header={t('oracleCollector.review.importSuccess')}
        >
          {importCounts
            ? t('collector.review.importCounts', importCounts)
            : t('oracleCollector.review.importSuccessMessage')}
        </Alert>
        <UploadResultAlerts warnings={importWarnings} />
        <SpaceBetween direction="horizontal" size="xs">
          <Button onClick={onCollectAgain}>
            {t('oracleCollector.review.collectAgain')}
          </Button>
          {csvUrl && (
            <Button
              iconName="download"
              variant="normal"
              onClick={() => {
                window.open(csvUrl);
              }}
            >
              {t('oracleCollector.review.downloadCsv')}
            </Button>
          )}
        </SpaceBetween>
      </SpaceBetween>
    );
  }

  // ─── Loading / Error states ───────────────────────────────────────────────

  if (collectedCsvError) {
    return (
      <Alert type="error" header={t('oracleCollector.review.loadError')}>
        {collectedCsvError}
      </Alert>
    );
  }

  if (!csvUrl) {
    return <Alert type="warning">{t('oracleCollector.review.noData')}</Alert>;
  }

  if (!collectedCsv) {
    return (
      <Box textAlign="center" padding={{ vertical: 'xxl' }}>
        <StatusIndicator type="loading">
          {t('oracleCollector.review.loadingData')}
        </StatusIndicator>
      </Box>
    );
  }

  if (collectedCsv.rows.length === 0) {
    return <Alert type="warning">{t('oracleCollector.review.noData')}</Alert>;
  }

  // ─── Review UI ────────────────────────────────────────────────────────────

  const totalCount = collectedCsv.rows.length;
  // Shown when the rows came from more than one host or listener, so two
  // same-named databases on one host read apart.
  const fromSeveralPlaces =
    new Set(collectedCsv.rows.map((row) => placeOfRow(row))).size > 1;

  const conflictText = (conflict: IdentifierConflict): string =>
    conflict.kind === 'duplicate'
      ? t('collector.review.conflictDuplicate', { other: conflict.other })
      : t('collector.review.conflictExisting', { other: conflict.other });

  return (
    <SpaceBetween size="l">
      <Table
        header={
          <Header variant="h3" counter={`(${totalCount})`}>
            {t('oracleCollector.review.collectedDataHeader')}
          </Header>
        }
        trackBy={(item: CsvRow) => rowKeyOf(item)}
        columnDefinitions={[
          {
            id: 'clusterName',
            header: t('oracleCollector.review.clusterNameColumn'),
            cell: (item: CsvRow) => (
              <Input
                value={
                  clusterNameEdits[rowKeyOf(item)] ?? item.clusterName ?? ''
                }
                onChange={({ detail }) =>
                  onClusterNameChange(rowKeyOf(item), detail.value)
                }
              />
            ),
          },
          {
            id: 'dbIdentifier',
            header: t('oracleCollector.review.dbIdentifierColumn'),
            cell: (item: CsvRow) => {
              const key = rowKeyOf(item);
              const conflict = identifierConflicts.get(key);
              const edited = dbIdentifierEdits[key];
              // A row is renamed only where it clashes, or once it was.
              if (!conflict && edited === undefined) {
                return item.dbIdentifier || '-';
              }
              const suggestion =
                conflict?.suggestion ?? suggestIdentifier(item);
              return (
                <SpaceBetween size="xxs">
                  <Input
                    value={edited ?? item.dbIdentifier ?? ''}
                    invalid={!!conflict}
                    ariaLabel={t('oracleCollector.review.dbIdentifierColumn')}
                    onChange={({ detail }) =>
                      onDbIdentifierChange(key, detail.value)
                    }
                  />
                  {conflict && (
                    <StatusIndicator type="warning">
                      {conflictText(conflict)}
                    </StatusIndicator>
                  )}
                  {conflict && suggestion !== (edited ?? item.dbIdentifier) && (
                    <Button
                      variant="inline-link"
                      onClick={() => onDbIdentifierChange(key, suggestion)}
                    >
                      {t('collector.review.useSuggestion', { suggestion })}
                    </Button>
                  )}
                </SpaceBetween>
              );
            },
          },
          ...(fromSeveralPlaces
            ? [
                {
                  id: 'sourceHost',
                  header: t('collector.review.sourceHostColumn'),
                  cell: (item: CsvRow) => placeOfRow(item) || '-',
                },
              ]
            : []),
          {
            id: 'dbEngineVersion',
            header: t('oracleCollector.review.versionColumn'),
            cell: (item: CsvRow) => item.dbEngineVersion || '-',
          },
          {
            id: 'dbEngineEdition',
            header: t('oracleCollector.review.editionColumn'),
            cell: (item: CsvRow) => item.dbEngineEdition || '-',
          },
        ]}
        items={collectedCsv.rows}
        variant="embedded"
      />

      {identifierConflicts.size > 0 && (
        <Alert
          type={importBlocked ? 'error' : 'warning'}
          header={t('collector.review.conflictsHeader', {
            count: identifierConflicts.size,
          })}
        >
          {t('collector.review.conflictsMessage')}
        </Alert>
      )}

      <Alert type="info">{t('oracleCollector.review.clusterNameTip')}</Alert>

      <Container
        header={
          <Header variant="h3">
            {t('oracleCollector.review.importSettingsHeader')}
          </Header>
        }
      >
        <SpaceBetween size="m">
          <FormField label={t('oracleCollector.review.targetRegionLabel')}>
            <Select
              selectedOption={targetRegion}
              onChange={({ detail }) =>
                onTargetRegionChange(detail.selectedOption as RegionOption)
              }
              options={AWS_REGIONS}
              placeholder={t('oracleCollector.review.selectRegion')}
            />
          </FormField>

          <Container>
            <ColumnLayout columns={2}>
              <div>
                <Box variant="awsui-key-label">
                  {t('oracleCollector.review.totalRecords')}
                </Box>
                <div>{totalCount}</div>
              </div>
              <div>
                <Box variant="awsui-key-label">
                  {t('oracleCollector.review.targetRegion')}
                </Box>
                <div>{targetRegion?.label || '-'}</div>
              </div>
            </ColumnLayout>
          </Container>
        </SpaceBetween>
      </Container>

      {importError && (
        <Alert type="error" header={t('oracleCollector.review.importError')}>
          {importError}
        </Alert>
      )}

      <Alert type="info">{t('oracleCollector.review.importInfo')}</Alert>
    </SpaceBetween>
  );
};

export default ReviewImportStep;
