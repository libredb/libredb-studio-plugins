/**
 * The calls the package can make, a closed list: a request names one of these, and the client takes a method from
 * nowhere else. Each says which field of its request the server routes by, which goes into `x-goog-request-params`.
 */
const SPANNER = "google.spanner.v1.Spanner";
const DATABASE_ADMIN = "google.spanner.admin.database.v1.DatabaseAdmin";
const OPERATIONS = "google.longrunning.Operations";

export const RPCS = Object.freeze({
  CreateSession: { service: SPANNER, routedBy: "database" },
  DeleteSession: { service: SPANNER, routedBy: "name" },
  BeginTransaction: { service: SPANNER, routedBy: "session" },
  Commit: { service: SPANNER, routedBy: "session" },
  Rollback: { service: SPANNER, routedBy: "session" },
  ExecuteStreamingSql: { service: SPANNER, routedBy: "session" },
  GetDatabaseDdl: { service: DATABASE_ADMIN, routedBy: "database" },
  UpdateDatabaseDdl: { service: DATABASE_ADMIN, routedBy: "database" },
  GetOperation: { service: OPERATIONS, routedBy: "name" },
  CancelOperation: { service: OPERATIONS, routedBy: "name" },
} as const);

export type RpcName = keyof typeof RPCS;
/** Every call but the one whose answer is a stream. */
export type UnaryName = Exclude<RpcName, "ExecuteStreamingSql">;

export interface Transaction {
  readonly single_use?: { readonly read_only: { readonly strong: true } };
  readonly id?: Uint8Array;
}

/** What each call sends. */
export interface Requests {
  readonly CreateSession: { readonly database: string; readonly session: { readonly creator_role?: string } };
  readonly DeleteSession: { readonly name: string };
  readonly BeginTransaction: {
    readonly session: string;
    readonly options: { readonly read_write: Readonly<Record<string, never>> };
  };
  readonly Commit: { readonly session: string; readonly transaction_id: Uint8Array };
  readonly Rollback: { readonly session: string; readonly transaction_id: Uint8Array };
  readonly ExecuteStreamingSql: {
    readonly session: string;
    readonly sql: string;
    readonly transaction: Transaction;
    readonly params?: { readonly fields: Readonly<Record<string, object>> };
    readonly param_types?: Readonly<Record<string, { readonly code: "STRING" }>>;
    readonly seqno?: number;
    readonly last_statement?: true;
  };
  readonly GetDatabaseDdl: { readonly database: string };
  readonly UpdateDatabaseDdl: {
    readonly database: string;
    readonly statements: readonly [string];
    readonly operation_id: string;
  };
  readonly GetOperation: { readonly name: string };
  readonly CancelOperation: { readonly name: string };
}

export interface Operation {
  readonly name: string;
  readonly done: boolean;
  /** Absent or null where the operation did not fail. */
  readonly error?: { readonly code: number; readonly message: string } | null;
}

/** What each call that answers once answers. */
export interface Answers {
  readonly CreateSession: { readonly name: string };
  readonly DeleteSession: object;
  readonly BeginTransaction: { readonly id: Uint8Array };
  readonly Commit: object;
  readonly Rollback: object;
  readonly GetDatabaseDdl: { readonly statements: readonly string[] };
  readonly UpdateDatabaseDdl: Operation;
  readonly GetOperation: Operation;
  readonly CancelOperation: object;
}
