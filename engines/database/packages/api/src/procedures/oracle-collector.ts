/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import { z } from 'zod';
import { publicProcedure } from '../init.js';
import { TRPCError } from '@trpc/server';
import {
  OracleConnectionConfigSchema,
  CreateConnectionInputSchema,
  UpdateConnectionInputSchema,
  GenerateUserScriptInputSchema,
  ProvisionUserInputSchema,
  ProvisionResultSchema,
  CheckPermissionsInputSchema,
  CheckPermissionsOutputSchema,
  StartCollectionInputSchema,
  GetCollectionStateInputSchema,
  CollectionTaskStateSchema,
  CollectionProgressInputSchema,
  type ICollectionProgressUpdate,
} from '../schema/oracle-collector.js';
import {
  listConnections as listConnectionsFn,
  getConnection as getConnectionFn,
  createConnection as createConnectionFn,
  updateConnection as updateConnectionFn,
  deleteConnection as deleteConnectionFn,
} from '../oracle-collector/connection-manager.js';
import { credentialStore } from '../oracle-collector/credential-store.js';
import { buildConnectString } from '../oracle-collector/sqlplus-executor.js';
import { runSqlInline } from '../oracle-collector/collector-sqlplus.js';
import {
  generateUserCreationScript,
  provisionUser as provisionUserFn,
} from '../oracle-collector/user-provisioner.js';
import { checkPermissions as checkPermissionsFn } from '../oracle-collector/permission-checker.js';
import {
  startCollection as startCollectionFn,
  readCollectionTaskState,
  PROGRESS_INTERVAL_MS,
} from '../oracle-collector/collection-orchestrator.js';
import { formatSqlErrors } from '../utils/errors.js';
import { sleep } from '../utils/sleep.js';

// ─── Shared Input Schemas ────────────────────────────────────────────────────

const ConnectionIdInputSchema = z.object({
  id: z.string().uuid().describe('Connection ID'),
});

// ─── List Connections ────────────────────────────────────────────────────────

export const listConnections = publicProcedure
  .meta({
    mcp: {
      enabled: true,
      name: 'list_oracle_connections',
      description:
        'List all saved Oracle database connections for data collection.',
    },
  })
  .output(z.array(OracleConnectionConfigSchema))
  .query(async () => {
    return listConnectionsFn();
  });

// ─── Get Connection ──────────────────────────────────────────────────────────

export const getConnectionProcedure = publicProcedure
  .meta({
    mcp: {
      enabled: true,
      name: 'get_oracle_connection',
      description: 'Get a single Oracle connection configuration by ID.',
    },
  })
  .input(ConnectionIdInputSchema)
  .output(OracleConnectionConfigSchema)
  .query(async (opts) => {
    try {
      return await getConnectionFn(opts.input.id);
    } catch {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: `Connection not found: ${opts.input.id}`,
      });
    }
  });

// ─── Create Connection ───────────────────────────────────────────────────────

export const createConnectionProcedure = publicProcedure
  .input(CreateConnectionInputSchema)
  .output(OracleConnectionConfigSchema)
  .mutation(async (opts) => {
    return createConnectionFn(opts.input);
  });

// ─── Update Connection ───────────────────────────────────────────────────────

export const updateConnectionProcedure = publicProcedure
  .input(UpdateConnectionInputSchema)
  .output(OracleConnectionConfigSchema)
  .mutation(async (opts) => {
    try {
      return await updateConnectionFn(opts.input);
    } catch {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: `Connection not found: ${opts.input.id}`,
      });
    }
  });

// ─── Delete Connection ───────────────────────────────────────────────────────

export const deleteConnectionProcedure = publicProcedure
  .input(ConnectionIdInputSchema)
  .mutation(async (opts) => {
    try {
      await getConnectionFn(opts.input.id);
    } catch {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: `Connection not found: ${opts.input.id}`,
      });
    }

    await deleteConnectionFn(opts.input.id);
  });

// ─── Test Connection ─────────────────────────────────────────────────────────

export const testConnection = publicProcedure
  .input(ConnectionIdInputSchema)
  .output(OracleConnectionConfigSchema)
  .mutation(async (opts) => {
    const { id } = opts.input;

    let config;
    try {
      config = await getConnectionFn(id);
    } catch {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: `Connection not found: ${id}`,
      });
    }

    const creds = await credentialStore.getCredentials(id);
    const connectString = buildConnectString(
      creds.username,
      creds.password,
      config.host,
      config.port,
      config.connectType,
      config.connectValue,
    );

    const result = await runSqlInline(
      connectString,
      "SELECT 'OK' FROM DUAL;\nEXIT;\n",
      { timeout: 30_000 },
    );

    const success = result.exitCode === 0 && result.errors.length === 0;
    const now = new Date().toISOString();

    // On success use an empty string (not undefined) so a stale error from a
    // previous failed attempt is actively cleared — updateConnection skips
    // undefined fields, which would otherwise leave the old error in place.
    const errorMessage = success
      ? ''
      : result.errors.length > 0
        ? formatSqlErrors(result.errors)
        : result.stderr.trim() || `sqlplus exited with code ${result.exitCode}`;

    return updateConnectionFn({
      id,
      lastTestStatus: success ? 'success' : 'failure',
      lastTestAt: now,
      lastTestError: errorMessage,
    });
  });

// ─── Generate User Script ────────────────────────────────────────────────────

export const generateUserScript = publicProcedure
  .meta({
    mcp: {
      enabled: true,
      name: 'generate_oracle_user_script',
      description:
        'Generate a SQL script to create a data collection user with required Oracle permissions.',
    },
  })
  .input(GenerateUserScriptInputSchema)
  .output(z.object({ script: z.string() }))
  .query(async (opts) => {
    const script = generateUserCreationScript(opts.input);
    return { script };
  });

// ─── Provision User ──────────────────────────────────────────────────────────

export const provisionUserProcedure = publicProcedure
  .input(ProvisionUserInputSchema)
  .output(ProvisionResultSchema)
  .mutation(async (opts) => {
    return provisionUserFn(opts.input);
  });

// ─── Check Permissions ───────────────────────────────────────────────────────

export const checkPermissionsProcedure = publicProcedure
  .meta({
    mcp: {
      enabled: true,
      name: 'check_oracle_permissions',
      description:
        'Check whether a connection has the required Oracle permissions for data collection.',
    },
  })
  .input(CheckPermissionsInputSchema)
  .output(CheckPermissionsOutputSchema)
  .query(async (opts) => {
    return checkPermissionsFn(opts.input);
  });

// ─── Start Collection ────────────────────────────────────────────────────────

export const startCollectionProcedure = publicProcedure
  .input(StartCollectionInputSchema)
  .mutation(async (opts) => {
    const { token, callback, migrationId, connectionIds } = opts.input;

    await startCollectionFn(token, migrationId, callback, connectionIds);

    return {};
  });

// ─── Get Collection State ────────────────────────────────────────────────────

export const getCollectionState = publicProcedure
  .meta({
    mcp: {
      enabled: true,
      name: 'get_oracle_collection_state',
      description:
        'Get the current state of an Oracle data collection task by its token.',
    },
  })
  .input(GetCollectionStateInputSchema)
  .output(CollectionTaskStateSchema)
  .query(async (opts) => {
    try {
      return await readCollectionTaskState(opts.input.token);
    } catch {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: `Collection task not found for token: ${opts.input.token}`,
      });
    }
  });

// ─── Collection Progress Subscription ────────────────────────────────────────

export const collectionProgress = publicProcedure
  .input(CollectionProgressInputSchema)
  .subscription(async function* (opts) {
    const { token } = opts.input;

    while (true) {
      let state;
      try {
        state = await readCollectionTaskState(token);
      } catch {
        yield {
          status: 'pending' as const,
          progress: 0,
          connections: [],
        } satisfies ICollectionProgressUpdate;
        await new Promise((resolve) =>
          setTimeout(resolve, PROGRESS_INTERVAL_MS),
        );
        continue;
      }

      const update: ICollectionProgressUpdate = {
        status: state.status,
        progress: state.progress,
        connections: state.connections,
      };

      yield update;

      if (
        state.status === 'completed' ||
        state.status === 'partial' ||
        state.status === 'failed'
      ) {
        return;
      }

      await sleep(PROGRESS_INTERVAL_MS);
    }
  });
