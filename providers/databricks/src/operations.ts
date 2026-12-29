/**
 * The requests the package sends, closed: what is not here is never asked for. One of them runs a statement, `start`,
 * and only the user's own is sent with it (execute.ts). Everything else but the stop is a GET.
 */

interface Operation {
  readonly method: "GET" | "POST";
  /** The path, with a `{}` for each part a request fills in. */
  readonly path: string;
}

export const OPERATIONS = Object.freeze({
  start: { method: "POST", path: "/api/2.0/sql/statements/" },
  status: { method: "GET", path: "/api/2.0/sql/statements/{}" },
  chunk: { method: "GET", path: "/api/2.0/sql/statements/{}/result/chunks/{}" },
  cancel: { method: "POST", path: "/api/2.0/sql/statements/{}/cancel" },
  warehouse: { method: "GET", path: "/api/2.0/sql/warehouses/{}" },
  history: { method: "GET", path: "/api/2.0/sql/history/queries" },
  catalogs: { method: "GET", path: "/api/2.1/unity-catalog/catalogs" },
  schemas: { method: "GET", path: "/api/2.1/unity-catalog/schemas" },
  tables: { method: "GET", path: "/api/2.1/unity-catalog/tables" },
  volumes: { method: "GET", path: "/api/2.1/unity-catalog/volumes" },
  functions: { method: "GET", path: "/api/2.1/unity-catalog/functions" },
  table: { method: "GET", path: "/api/2.1/unity-catalog/tables/{}" },
  volume: { method: "GET", path: "/api/2.1/unity-catalog/volumes/{}" },
  function: { method: "GET", path: "/api/2.1/unity-catalog/functions/{}" },
} as const satisfies Readonly<Record<string, Operation>>);

export type OperationName = keyof typeof OPERATIONS;

/** What a refused operation would have done, as a refusal says it to the user, and what allows it. */
export const RIGHTS: Readonly<Record<OperationName, { readonly purpose: string; readonly allow: string }>> =
  Object.freeze({
    start: { purpose: "run statements on this warehouse", allow: "the scope sql and CAN USE on the warehouse" },
    status: { purpose: "read a statement's state", allow: "the scope sql" },
    chunk: { purpose: "read a statement's result", allow: "the scope sql" },
    cancel: { purpose: "stop statements", allow: "the scope sql" },
    warehouse: { purpose: "read the warehouse", allow: "the scope sql and CAN USE on the warehouse" },
    history: { purpose: "read Query History", allow: "the scope sql" },
    catalogs: { purpose: "list catalogs", allow: "the scope unity-catalog with Read" },
    schemas: { purpose: "list schemas", allow: "the scope unity-catalog with Read, and USE CATALOG" },
    tables: { purpose: "list tables", allow: "the scope unity-catalog with Read, USE CATALOG and USE SCHEMA" },
    volumes: { purpose: "list volumes", allow: "the scope unity-catalog with Read, USE CATALOG and USE SCHEMA" },
    functions: { purpose: "list functions", allow: "the scope unity-catalog with Read, USE CATALOG and USE SCHEMA" },
    table: { purpose: "read a table's description", allow: "the scope unity-catalog with Read, and SELECT" },
    volume: { purpose: "read a volume's description", allow: "the scope unity-catalog with Read, and READ VOLUME" },
    function: { purpose: "read a function's description", allow: "the scope unity-catalog with Read, and EXECUTE" },
  });

/**
 * What starts a statement, asks after it, reads it and stops it. A statement has one of these out at a time, so with a
 * socket for each statement a stop never waits behind the tree or a panel.
 */
export const OF_A_STATEMENT: ReadonlySet<OperationName> = new Set(["start", "status", "chunk", "cancel"]);

/** The path of an operation with `parts` in its places, each as one segment. */
export function pathOf(operation: OperationName, parts: readonly string[]): string {
  let at = 0;
  const path = OPERATIONS[operation].path.replaceAll("{}", () => encodeURIComponent(parts[at++] ?? ""));
  if (at !== parts.length || parts.includes("")) {
    throw new Error(`The path of ${operation} takes ${at} parts, each with a text, and was given ${parts.length}.`);
  }
  return path;
}
