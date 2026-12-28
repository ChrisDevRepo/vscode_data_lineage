import catalog from '../../assets/dmvQueries.yaml?raw';
import { parseTrustedCatalogConfig } from '../engine/catalogQueryGuard';

export { importDatabase, previewDatabase } from '../engine/databaseImport';
export type { DbImportSession, DbQuerySession } from '../engine/db/dbSession';
export type { DmvQuery } from '../engine/connectionManager';
export type { DatabaseModel, SchemaPreview } from '../engine/types';
export type { LogChannel } from '../utils/log';
export type { SimpleExecuteResult } from '../types/database';

/** The validated catalog queries shipped with this version of the importer. */
export const defaultCatalogQueries = () => parseTrustedCatalogConfig(catalog).queries;
