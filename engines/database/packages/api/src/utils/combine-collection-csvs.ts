/**
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from 'node:fs/promises';
import { formatCsvLine, parseCsv } from '../oracle-collector/csv-merger.js';

/**
 * The column that says which connection a combined row came from. The review
 * step keys its edits by it, so two instances' databases of the same name
 * stay apart; the import leaves it out of the inventory.
 */
export const COLLECTOR_CONNECTION_ID_COLUMN = 'collectorConnectionId';

/** One connection's merged collection CSV. */
export interface IConnectionCsv {
  readonly connectionId: string;
  readonly filePath: string;
}

/**
 * Combine the merged CSVs of several connections into one at `outputPath`.
 * Connections can produce different columns (an 11g and a 12c database run
 * different scripts), so the header is the union of every file's, in the order
 * first seen, and each row is filled in by column name, blank where its file
 * had no such column. Every row ends with the connection it came from.
 */
export async function combineConnectionCsvs(
  inputs: ReadonlyArray<IConnectionCsv>,
  outputPath: string,
): Promise<string> {
  const files = await Promise.all(
    inputs.map(async (input) => ({
      connectionId: input.connectionId,
      ...parseCsv(await fs.readFile(input.filePath, 'utf-8')),
    })),
  );

  const headers: string[] = [];
  for (const file of files) {
    for (const header of file.headers) {
      if (
        header !== COLLECTOR_CONNECTION_ID_COLUMN &&
        !headers.includes(header)
      ) {
        headers.push(header);
      }
    }
  }

  const lines = [formatCsvLine([...headers, COLLECTOR_CONNECTION_ID_COLUMN])];
  for (const file of files) {
    const indexOf = new Map(file.headers.map((h, i) => [h, i]));
    for (const row of file.rows) {
      lines.push(
        formatCsvLine([
          ...headers.map((h) => {
            const i = indexOf.get(h);
            return i === undefined ? '' : (row[i] ?? '');
          }),
          file.connectionId,
        ]),
      );
    }
  }

  await fs.writeFile(outputPath, lines.join('\n') + '\n');
  return outputPath;
}
