/**
 * The operations of the API the package sends, closed: what is not here is never asked for. One of them runs a query,
 * StartQueryExecution, and only the user's own statement is sent with it (execute.ts).
 */
export const OPERATIONS = Object.freeze([
  "GetWorkGroup",
  "StartQueryExecution",
  "GetQueryExecution",
  "StopQueryExecution",
  "GetQueryResults",
  "ListDataCatalogs",
  "ListDatabases",
  "ListTableMetadata",
  "GetTableMetadata",
  "ListQueryExecutions",
  "BatchGetQueryExecution",
] as const);

export type OperationName = (typeof OPERATIONS)[number];

/** The rights an operation of the package's own needs, as a refusal of one names them. */
export const RIGHTS: Readonly<Partial<Record<OperationName, string>>> = Object.freeze({
  GetWorkGroup: "athena:GetWorkGroup",
  GetQueryExecution: "athena:GetQueryExecution",
  GetQueryResults: "athena:GetQueryResults, and s3:GetObject on the query result location",
  StopQueryExecution: "athena:StopQueryExecution",
  ListDataCatalogs: "athena:ListDataCatalogs",
  ListDatabases: "athena:ListDatabases and glue:GetDatabases",
  ListTableMetadata: "athena:ListTableMetadata and glue:GetTables",
  GetTableMetadata: "athena:GetTableMetadata and glue:GetTable",
  ListQueryExecutions: "athena:ListQueryExecutions",
  BatchGetQueryExecution: "athena:BatchGetQueryExecution",
});

/** What a refused operation would have done, as a refusal says it to the user. */
export const PURPOSE: Readonly<Partial<Record<OperationName, string>>> = Object.freeze({
  GetWorkGroup: "read the workgroup",
  GetQueryExecution: "read a statement's state",
  GetQueryResults: "read a statement's result",
  StopQueryExecution: "stop statements",
  ListDataCatalogs: "list data sources",
  ListDatabases: "list databases",
  ListTableMetadata: "list tables",
  GetTableMetadata: "read a table's description",
  ListQueryExecutions: "list the workgroup's statements",
  BatchGetQueryExecution: "read the workgroup's statements",
});

/**
 * What starts a statement, asks after it and stops it. A statement has one of these out at a time, so with a socket for
 * each statement a stop never waits behind the tree, a panel or a result.
 */
export const OF_A_STATEMENT: ReadonlySet<OperationName> = new Set([
  "StartQueryExecution",
  "GetQueryExecution",
  "StopQueryExecution",
]);
