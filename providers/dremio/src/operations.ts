/**
 * The requests the package sends, closed: what is not here is never asked for. One of them runs a statement, `start`,
 * and only the user's own is sent with it (execute.ts). Everything else but the sign-in, its end and the stop is a GET.
 */
import { refusedBeforeSend } from "./errors";

interface Operation {
  readonly method: "GET" | "POST" | "DELETE";
  /** The path, with a `{}` for each part a request fills in; `{names}` stands for the names of a catalog entry. */
  readonly path: string;
}

export const OPERATIONS = Object.freeze({
  login: { method: "POST", path: "/apiv2/login" },
  logout: { method: "DELETE", path: "/apiv2/login" },
  start: { method: "POST", path: "/api/v3/sql" },
  job: { method: "GET", path: "/api/v3/job/{}" },
  results: { method: "GET", path: "/api/v3/job/{}/results" },
  cancel: { method: "POST", path: "/api/v3/job/{}/cancel" },
  top: { method: "GET", path: "/api/v3/catalog" },
  entry: { method: "GET", path: "/api/v3/catalog/by-path/{names}" },
  info: { method: "GET", path: "/api/v3/info" },
} as const satisfies Readonly<Record<string, Operation>>);

export type OperationName = keyof typeof OPERATIONS;

/** What starts a statement, asks after it and reads it: these have sockets of their own, so no tree holds them up. */
export const OF_A_STATEMENT: ReadonlySet<OperationName> = new Set(["start", "job", "results"]);

/** The form of a job's id. */
export const JOB_ID = /^[0-9A-Za-z-]{1,64}$/;

/** The longest path that is sent; Dremio answers one over 8,190 bytes with a page. */
const MAX_PATH_BYTES = 8_000;
const NOT_IN_AN_ADDRESS =
  "The name of this object cannot stand in an address, so it is not opened here. Use it in the editor. Nothing was sent.";

/** Whether an address keeps `name`: a dot alone is a step in a path, and some servers take a control character out. */
const isKept = (name: string): boolean =>
  name !== "" && name !== "." && name !== ".." && name.isWellFormed() && !/\p{Cc}/u.test(name);

/** The path of an operation with `parts` in its places, each as one segment. */
export function pathOf(operation: OperationName, parts: readonly string[]): string {
  const { path } = OPERATIONS[operation];
  if (path.endsWith("{names}")) {
    if (parts.length === 0 || !parts.every(isKept)) throw refusedBeforeSend(NOT_IN_AN_ADDRESS);
    const full = path.replace("{names}", () => parts.map((name) => encodeURIComponent(name)).join("/"));
    if (full.length > MAX_PATH_BYTES) throw refusedBeforeSend(NOT_IN_AN_ADDRESS);
    return full;
  }
  const [id, ...more] = parts;
  if (path.includes("{}") !== (id !== undefined) || more.length > 0 || (id !== undefined && !JOB_ID.test(id))) {
    throw new Error(`The path of ${operation} takes the id of a job where it names one, and nothing else.`);
  }
  return path.replace("{}", () => id ?? "");
}
