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
  type ConnectType,
  type OracleEndpoint,
  type OracleRow,
  type OracleTargetSettings,
  type OracleVersion,
  type UserScope,
} from './targets';

export interface TargetsStepProps {
  client: ReturnType<typeof createEngineDatabaseApiClient>;
  settings: OracleTargetSettings;
  rows: OracleRow[];
  /** Why Next was refused, shown once the user has tried. */
  problems: string[];
  onSettingsChange: (change: Partial<OracleTargetSettings>) => void;
  onAddEmpty: () => void;
  onRowChange: (key: string, change: RowEdit<OracleEndpoint>) => void;
  onRemove: (key: string) => void;
}

/**
 * The first step of the Oracle collector: the settings every database shares
 * and the table of databases to collect.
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
  const [scripts, setScripts] = useState<
    { label: string; script: string }[] | null
  >(null);
  const [scriptError, setScriptError] = useState<string | null>(null);

  const scopeOptions = [
    { value: 'pdb', label: t('oracleCollector.userSetup.scopePdb') },
    { value: 'cdb', label: t('oracleCollector.userSetup.scopeCdb') },
  ];
  const versionOptions = [
    { value: '12c+', label: t('oracleCollector.connection.version12c') },
    { value: '11g', label: t('oracleCollector.connection.version11g') },
  ];
  const methodOptions = [
    {
      value: 'SERVICE_NAME',
      label: t('oracleCollector.userSetup.serviceName'),
    },
    { value: 'SID', label: t('oracleCollector.userSetup.sid') },
  ];

  // One script per scope and version in use: the SQL differs only by those.
  const handleShowScripts = async () => {
    setScriptError(null);
    const combos = new Map<
      string,
      { scope: UserScope; version: OracleVersion }
    >();
    for (const row of rows.filter(
      (r) =>
        !r.excluded &&
        creationFor(r, settings.userCreation, settings.creationPerRow) ===
          'manual',
    )) {
      const { userScope, oracleVersion } = row.endpoint;
      combos.set(`${userScope}/${oracleVersion}`, {
        scope: userScope,
        version: oracleVersion,
      });
    }
    try {
      const results = await Promise.all(
        [...combos.values()].map(async ({ scope, version }) => ({
          label: `${scope === 'cdb' ? 'CDB' : 'PDB'} / ${version}`,
          script: (
            await client.collector.oracle.generateUserScript.query({
              username: settings.collectorUsername.trim() || 'mat_collector',
              password: settings.collectorPassword,
              userScope: scope,
              oracleVersion: version,
            })
          ).script,
        })),
      );
      setScripts(results);
    } catch (error) {
      setScriptError(error instanceof Error ? error.message : String(error));
    }
  };

  // How each listed database's user is made, and which methods are in use.
  const creationOf = (row: OracleRow) =>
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
  const columns: TableProps.ColumnDefinition<OracleRow>[] = [
    {
      id: 'host',
      header: t('oracleCollector.userSetup.hostLabel'),
      minWidth: 220,
      cell: (row) => (
        <Input
          value={row.endpoint.host}
          placeholder="db01.example.com"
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
      header: t('oracleCollector.userSetup.portLabel'),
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
      id: 'connectType',
      header: t('oracleCollector.userSetup.connectMethodLabel'),
      minWidth: 176,
      cell: (row) => (
        <Select
          expandToViewport
          selectedOption={
            methodOptions.find((o) => o.value === row.endpoint.connectType)!
          }
          options={methodOptions}
          onChange={({ detail }) =>
            onRowChange(row.key, {
              endpoint: {
                ...row.endpoint,
                connectType: detail.selectedOption.value as ConnectType,
              },
            })
          }
        />
      ),
    },
    {
      id: 'connectValue',
      header: t('collector.targets.serviceColumn'),
      minWidth: 176,
      cell: (row) => (
        <Input
          value={row.endpoint.connectValue}
          placeholder="ORCLPDB1"
          onChange={({ detail }) =>
            onRowChange(row.key, {
              endpoint: { ...row.endpoint, connectValue: detail.value },
            })
          }
        />
      ),
    },
    {
      id: 'userScope',
      header: t('oracleCollector.userSetup.userScopeLabel'),
      minWidth: 190,
      cell: (row) => (
        <Select
          expandToViewport
          selectedOption={
            scopeOptions.find((o) => o.value === row.endpoint.userScope)!
          }
          options={scopeOptions}
          onChange={({ detail }) =>
            onRowChange(row.key, {
              endpoint: {
                ...row.endpoint,
                userScope: detail.selectedOption.value as UserScope,
              },
            })
          }
        />
      ),
    },
    {
      id: 'oracleVersion',
      header: t('oracleCollector.connection.oracleVersionLabel'),
      minWidth: 200,
      cell: (row) => (
        <Select
          expandToViewport
          selectedOption={
            versionOptions.find((o) => o.value === row.endpoint.oracleVersion)!
          }
          options={versionOptions}
          onChange={({ detail }) =>
            onRowChange(row.key, {
              endpoint: {
                ...row.endpoint,
                oracleVersion: detail.selectedOption.value as OracleVersion,
              },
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
            cell: (row: OracleRow) => (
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
    ...(settings.dbaPerRow && anyAutomatic
      ? [
          {
            id: 'dbaUsername',
            header: t('oracleCollector.userSetup.dbaUsernameLabel'),
            minWidth: 176,
            cell: (row: OracleRow) =>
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
            id: 'dbaPassword',
            header: t('oracleCollector.userSetup.dbaPasswordLabel'),
            minWidth: 176,
            cell: (row: OracleRow) =>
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
      <Alert type="info">{t('oracleCollector.userSetup.infoAlert')}</Alert>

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
              label={t('oracleCollector.userSetup.collectorUsernameLabel')}
              description={t(
                'oracleCollector.userSetup.collectorUsernameDescription',
              )}
            >
              <Input
                value={settings.collectorUsername}
                onChange={({ detail }) =>
                  onSettingsChange({ collectorUsername: detail.value })
                }
              />
            </FormField>
            <FormField
              label={t('oracleCollector.userSetup.collectorPasswordLabel')}
              description={t(
                'oracleCollector.userSetup.collectorPasswordDescription',
              )}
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
              label={t('oracleCollector.userSetup.creationMethodLabel')}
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
                checked={settings.dbaPerRow}
                onChange={({ detail }) =>
                  onSettingsChange({ dbaPerRow: detail.checked })
                }
              >
                {t('collector.targets.dbaPerRow')}
              </Toggle>
              {!settings.dbaPerRow && (
                <ColumnLayout columns={2}>
                  <FormField
                    label={t('oracleCollector.userSetup.dbaUsernameLabel')}
                    description={t(
                      'oracleCollector.userSetup.dbaUsernameDescription',
                    )}
                  >
                    <Input
                      value={settings.dbaUsername}
                      onChange={({ detail }) =>
                        onSettingsChange({ dbaUsername: detail.value })
                      }
                    />
                  </FormField>
                  <FormField
                    label={t('oracleCollector.userSetup.dbaPasswordLabel')}
                  >
                    <Input
                      type="password"
                      value={settings.dbaPassword}
                      onChange={({ detail }) =>
                        onSettingsChange({ dbaPassword: detail.value })
                      }
                    />
                  </FormField>
                </ColumnLayout>
              )}
            </SpaceBetween>
          )}

          {anyManual && (
            <SpaceBetween size="s">
              <Button onClick={handleShowScripts}>
                {t('oracleCollector.userSetup.generateScript')}
              </Button>
              {scriptError && <Alert type="error">{scriptError}</Alert>}
              {scripts?.map(({ label, script }) => (
                <FormField key={label} label={label}>
                  <Box variant="code">
                    <pre style={{ whiteSpace: 'pre-wrap', margin: 0 }}>
                      {script}
                    </pre>
                  </Box>
                </FormField>
              ))}
            </SpaceBetween>
          )}

          <Toggle
            checked={settings.skipPdbDiscovery}
            onChange={({ detail }) =>
              onSettingsChange({ skipPdbDiscovery: detail.checked })
            }
          >
            {t('oracleCollector.connection.skipPdbDiscovery')}
          </Toggle>
        </SpaceBetween>
      </Container>
    </SpaceBetween>
  );
};

export default TargetsStep;
