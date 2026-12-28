/**
 * Result and metadata shapes shared by the database session and the DMV consumers; the built-in
 * connection produces them.
 */

export interface DbCellValue {
  /** Formatted cell value. */
  displayValue: string;
  /** Whether the cell value is `NULL`. */
  isNull: boolean;
}

/** Column metadata of a query result. */
export interface IDbColumn {
  /** Result column name; consumers look up cells by it. */
  columnName: string;
}

/** Query result of one SQL batch. */
export interface SimpleExecuteResult {
  /** Number of rows returned or affected by the query. */
  rowCount: number;
  /** Metadata for the result columns. */
  columnInfo: IDbColumn[];
  /** Tabular query result rows. */
  rows: DbCellValue[][];
}

/** Server metadata the engine reads: the SQL engine edition identifier. */
export interface IServerInfo {
  engineEditionId: number;
}
