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
import Table, { type TableProps } from '@cloudscape-design/components/table';
import type { TargetRow } from '../collector-targets';

export interface TargetsTableProps<E> {
  rows: TargetRow<E>[];
  /** The engine's columns; a remove column is added after them. */
  columns: TableProps.ColumnDefinition<TargetRow<E>>[];
  onAddEmpty: () => void;
  onRemove: (key: string) => void;
  /** Shown under the table, e.g. why Next is refused. */
  errorText?: string;
}

/**
 * The databases to collect, one editable row each, shared by the Oracle and
 * SQL Server collectors. Rows are added one at a time.
 */
function TargetsTable<E>({
  rows,
  columns,
  onAddEmpty,
  onRemove,
  errorText,
}: TargetsTableProps<E>): React.ReactElement {
  const { t } = useTranslation('engine-database');
  return (
    <SpaceBetween size="m">
      <Table
        header={
          <Header
            variant="h3"
            counter={`(${rows.length})`}
            description={t('collector.targets.description')}
            actions={
              <Button iconName="add-plus" onClick={onAddEmpty}>
                {t('collector.targets.addRow')}
              </Button>
            }
          >
            {t('collector.targets.header')}
          </Header>
        }
        trackBy="key"
        columnDefinitions={[
          ...columns,
          {
            id: 'remove',
            header: '',
            cell: (row) => (
              <Button
                variant="icon"
                iconName="remove"
                ariaLabel={t('collector.targets.remove')}
                onClick={() => onRemove(row.key)}
              />
            ),
          },
        ]}
        items={rows}
        variant="embedded"
        wrapLines
        empty={<Box textAlign="center">{t('collector.targets.empty')}</Box>}
      />
      {errorText && <Alert type="error">{errorText}</Alert>}
    </SpaceBetween>
  );
}

export default TargetsTable;
