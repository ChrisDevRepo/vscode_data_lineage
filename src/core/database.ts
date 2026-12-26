import catalog from '../../assets/dmvQueries.yaml?raw';
import { assertPermittedCatalogSql, parseTrustedCatalogConfig } from '../engine/catalogQueryGuard';
import { importDatabase as load, previewDatabase as preview } from '../engine/databaseImport';

export type { DbImportSession, DbQuerySession } from '../engine/db/dbSession';
export type { DmvQuery } from '../engine/connectionManager';
export type { DatabaseModel, SchemaPreview } from '../engine/types';
export type { LogChannel } from '../utils/log';
export type { SimpleExecuteResult } from '../types/database';

/** The validated catalog queries shipped with this version of the importer. */
export const defaultCatalogQueries = () => parseTrustedCatalogConfig(catalog).queries;

/** Preview schemas on the host's authorized query session. */
export function previewDatabase(...args: Parameters<typeof preview>): ReturnType<typeof preview> {
  assertPermittedCatalogSql(args[1].queries);
  return preview(...args);
}

/** Load selected schemas with the same catalog-query guard as the desktop connector. */
export function importDatabase(...args: Parameters<typeof load>): ReturnType<typeof load> {
  assertPermittedCatalogSql(args[1].queries);
  return load(...args);
}
