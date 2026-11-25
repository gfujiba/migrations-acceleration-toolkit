/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import ColumnLayout from '@cloudscape-design/components/column-layout';
import Container from '@cloudscape-design/components/container';
import FormField from '@cloudscape-design/components/form-field';
import Header from '@cloudscape-design/components/header';
import Input from '@cloudscape-design/components/input';
import RadioGroup from '@cloudscape-design/components/radio-group';
import Select from '@cloudscape-design/components/select';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Toggle from '@cloudscape-design/components/toggle';
import type { TableProps } from '@cloudscape-design/components/table';
import type { createEngineDatabaseApiClient } from '../api-client';
import {
  creationFor,
  type RowEdit,
  type UserCreation,
} from '../collector-targets';
import TargetsTable from '../collector-targets/TargetsTable';
import {
  type SqlServerEndpoint,
  type SqlServerRow,
  type SqlServerTargetSettings,
} from './targets';

export interface TargetsStepProps {
  client: ReturnType<typeof createEngineDatabaseApiClient>;
  settings: SqlServerTargetSettings;
  rows: SqlServerRow[];
  /** Why Next was refused, shown once the user has tried. */
  problems: string[];
  onSettingsChange: (change: Partial<SqlServerTargetSettings>) => void;
  onAddEmpty: () => void;
  onRowChange: (key: string, change: RowEdit<SqlServerEndpoint>) => void;
  onRemove: (key: string) => void;
}

/**
 * The first step of the SQL Server collector: the settings every server
 * shares and the table of servers to collect.
 */
const TargetsStep: React.FC<TargetsStepProps> = ({
  client,
  settings,
  rows,
  problems,
  onSettingsChange,
  onAddEmpty,
  onRowChange,
  onRemove,
}) => {
  const { t } = useTranslation('engine-database');
  const [script, setScript] = useState<string | null>(null);
  const [scriptError, setScriptError] = useState<string | null>(null);

  // The login SQL is the same for every server.
  const handleShowScript = async () => {
    setScriptError(null);
    try {
      const result = await client.collector.sqlServer.generateUserScript.query({
        username: settings.collectorUsername.trim() || 'mat_collector',
        password: settings.collectorPassword,
      });
      setScript(result.script);
    } catch (error) {
      setScriptError(error instanceof Error ? error.message : String(error));
    }
  };

  // How each listed database's user is made, and which methods are in use.
  const creationOf = (row: SqlServerRow) =>
    creationFor(row, settings.userCreation, settings.creationPerRow);
  const listed = rows.filter((r) => !r.excluded);
  const anyAutomatic = settings.creationPerRow
    ? listed.some((r) => creationOf(r) === 'automatic')
    : settings.userCreation === 'automatic';
  const anyManual = settings.creationPerRow
    ? listed.some((r) => creationOf(r) === 'manual')
    : settings.userCreation === 'manual';
  const creationOptions = [
    { value: 'automatic', label: t('collector.targets.methodAutomatic') },
    { value: 'manual', label: t('collector.targets.methodManual') },
  ];

  // The selects open over the page: inside the table their list would open
  // within its scroll area and be cut off.
  const columns: TableProps.ColumnDefinition<SqlServerRow>[] = [
    {
      id: 'host',
      header: t('sqlServerCollector.userSetup.hostLabel'),
      minWidth: 240,
      cell: (row) => (
        <Input
          value={row.endpoint.host}
          placeholder="sql01.example.com"
          onChange={({ detail }) =>
            onRowChange(row.key, {
              endpoint: { ...row.endpoint, host: detail.value },
            })
          }
        />
      ),
    },
    {
      id: 'port',
      header: t('sqlServerCollector.userSetup.portLabel'),
      minWidth: 130,
      cell: (row) => (
        <Input
          type="number"
          value={String(row.endpoint.port)}
          onChange={({ detail }) =>
            onRowChange(row.key, {
              endpoint: { ...row.endpoint, port: Number(detail.value) },
            })
          }
        />
      ),
    },
    {
      id: 'instanceName',
      header: t('sqlServerCollector.userSetup.instanceLabel'),
      minWidth: 200,
      cell: (row) => (
        <Input
          value={row.endpoint.instanceName}
          onChange={({ detail }) =>
            onRowChange(row.key, {
              endpoint: { ...row.endpoint, instanceName: detail.value },
            })
          }
        />
      ),
    },
    ...(settings.creationPerRow
      ? [
          {
            id: 'userCreation',
            header: t('collector.targets.creationColumn'),
            minWidth: 150,
            cell: (row: SqlServerRow) => (
              <Select
                expandToViewport
                selectedOption={
                  creationOptions.find((o) => o.value === row.userCreation)!
                }
                options={creationOptions}
                onChange={({ detail }) =>
                  onRowChange(row.key, {
                    userCreation: detail.selectedOption.value as UserCreation,
                  })
                }
              />
            ),
          },
        ]
      : []),
    ...(settings.adminPerRow && anyAutomatic
      ? [
          {
            id: 'adminUsername',
            header: t('sqlServerCollector.userSetup.adminUsernameLabel'),
            minWidth: 176,
            cell: (row: SqlServerRow) =>
              creationOf(row) === 'manual' ? (
                '-'
              ) : (
                <Input
                  value={row.dbaUsername ?? ''}
                  onChange={({ detail }) =>
                    onRowChange(row.key, { dbaUsername: detail.value })
                  }
                />
              ),
          },
          {
            id: 'adminPassword',
            header: t('sqlServerCollector.userSetup.adminPasswordLabel'),
            minWidth: 176,
            cell: (row: SqlServerRow) =>
              creationOf(row) === 'manual' ? (
                '-'
              ) : (
                <Input
                  type="password"
                  value={row.dbaPassword ?? ''}
                  onChange={({ detail }) =>
                    onRowChange(row.key, { dbaPassword: detail.value })
                  }
                />
              ),
          },
        ]
      : []),
  ];

  return (
    <SpaceBetween size="l">
      <Alert type="info">{t('sqlServerCollector.userSetup.infoAlert')}</Alert>

      <TargetsTable
        rows={rows}
        columns={columns}
        onAddEmpty={onAddEmpty}
        onRemove={onRemove}
        errorText={problems.length > 0 ? problems.join(' ') : undefined}
      />

      <Container
        header={
          <Header
            variant="h3"
            description={t('collector.targets.settingsDescription')}
          >
            {t('collector.targets.settingsHeader')}
          </Header>
        }
      >
        <SpaceBetween size="m">
          <ColumnLayout columns={2}>
            <FormField
              label={t('sqlServerCollector.userSetup.collectorUsernameLabel')}
            >
              <Input
                value={settings.collectorUsername}
                onChange={({ detail }) =>
                  onSettingsChange({ collectorUsername: detail.value })
                }
              />
            </FormField>
            <FormField
              label={t('sqlServerCollector.userSetup.collectorPasswordLabel')}
            >
              <Input
                type="password"
                value={settings.collectorPassword}
                onChange={({ detail }) =>
                  onSettingsChange({ collectorPassword: detail.value })
                }
              />
            </FormField>
          </ColumnLayout>

          <Toggle
            checked={settings.creationPerRow}
            onChange={({ detail }) =>
              onSettingsChange({ creationPerRow: detail.checked })
            }
          >
            {t('collector.targets.creationPerRow')}
          </Toggle>
          {!settings.creationPerRow && (
            <FormField
              label={t('sqlServerCollector.userSetup.creationMethodLabel')}
            >
              <RadioGroup
                value={settings.userCreation}
                onChange={({ detail }) =>
                  onSettingsChange({
                    userCreation: detail.value as UserCreation,
                  })
                }
                items={[
                  {
                    value: 'automatic',
                    label: t('collector.targets.methodAutomatic'),
                    description: t(
                      'collector.targets.methodAutomaticDescription',
                    ),
                  },
                  {
                    value: 'manual',
                    label: t('collector.targets.methodManual'),
                    description: t('collector.targets.methodManualDescription'),
                  },
                ]}
              />
            </FormField>
          )}

          {anyAutomatic && (
            <SpaceBetween size="s">
              <Toggle
                checked={settings.adminPerRow}
                onChange={({ detail }) =>
                  onSettingsChange({ adminPerRow: detail.checked })
                }
              >
                {t('collector.targets.adminPerRow')}
              </Toggle>
              {!settings.adminPerRow && (
                <ColumnLayout columns={2}>
                  <FormField
                    label={t('sqlServerCollector.userSetup.adminUsernameLabel')}
                  >
                    <Input
                      value={settings.adminUsername}
                      onChange={({ detail }) =>
                        onSettingsChange({ adminUsername: detail.value })
                      }
                    />
                  </FormField>
                  <FormField
                    label={t('sqlServerCollector.userSetup.adminPasswordLabel')}
                  >
                    <Input
                      type="password"
                      value={settings.adminPassword}
                      onChange={({ detail }) =>
                        onSettingsChange({ adminPassword: detail.value })
                      }
                    />
                  </FormField>
                </ColumnLayout>
              )}
            </SpaceBetween>
          )}

          {anyManual && (
            <SpaceBetween size="s">
              <Button onClick={handleShowScript}>
                {t('sqlServerCollector.userSetup.generateScript')}
              </Button>
              {scriptError && <Alert type="error">{scriptError}</Alert>}
              {script && (
                <Box variant="code">
                  <pre style={{ whiteSpace: 'pre-wrap', margin: 0 }}>
                    {script}
                  </pre>
                </Box>
              )}
            </SpaceBetween>
          )}

          <ColumnLayout columns={2}>
            <Toggle
              checked={settings.encrypt}
              onChange={({ detail }) =>
                onSettingsChange({ encrypt: detail.checked })
              }
            >
              {t('sqlServerCollector.connection.encrypt')}
            </Toggle>
            <Toggle
              checked={settings.trustServerCertificate}
              onChange={({ detail }) =>
                onSettingsChange({ trustServerCertificate: detail.checked })
              }
            >
              {t('sqlServerCollector.connection.trustServerCertificate')}
            </Toggle>
          </ColumnLayout>
        </SpaceBetween>
      </Container>
    </SpaceBetween>
  );
};

export default TargetsStep;
