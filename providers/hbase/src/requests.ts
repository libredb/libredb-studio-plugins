/**
 * The requests of HBase's REST server the package sends, by name, each saying whether it writes. The table is closed:
 * the client takes a request by its name here, and nothing outside this module names a method or a path.
 *
 * No request makes a scanner on the server, and a scan always states how many batches it takes and how large one is. Its
 * address ends in a literal star. A row that is written is named in base64url, which takes every key.
 */

/** The cells of a table from one row to another. */
export interface ScanRequest {
  readonly name: "scan";
  readonly table: string;
  /** The most batches of cells. */
  readonly limit: number;
  /** The most cells of one batch, which holds cells of one row. */
  readonly batchSize: number;
  readonly versions?: number;
  readonly time?: readonly [from: string, to: string];
  readonly families?: readonly string[];
  /** The first row and the one behind the last, where each is text. */
  readonly startRow?: string;
  readonly endRow?: string;
  /** A filter in HBase's filter language. */
  readonly filter?: Buffer;
}

export type HBaseRequest =
  | { readonly name: "version" | "cluster" | "status" | "namespaces" }
  | { readonly name: "tables"; readonly namespace: string }
  | { readonly name: "schema" | "regions"; readonly table: string }
  | ScanRequest
  | {
      readonly name: "put";
      readonly table: string;
      readonly row: Buffer;
      readonly column: Buffer;
      readonly value: Buffer;
      /** Its digits, or undefined for the server's clock. */
      readonly timestamp: string | undefined;
    }
  | {
      readonly name: "delete";
      readonly table: string;
      readonly row: Buffer;
      /** The family alone for every column of it, or undefined for the whole row. */
      readonly column: Buffer | undefined;
    };
export type RequestName = HBaseRequest["name"];

/** A request as it is sent, its path behind the connection's prefix. */
export interface Target {
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly params: URLSearchParams;
  readonly body?: string;
}

interface Entry<Name extends RequestName> {
  readonly writes: boolean;
  readonly target: (request: Extract<HBaseRequest, { readonly name: Name }>) => Target;
}

const get = (path: string, params: Readonly<Record<string, string>> = {}): Target => ({
  method: "GET",
  path,
  params: new URLSearchParams(params),
});
const reads = <Name extends RequestName>(target: Entry<Name>["target"]): Entry<Name> =>
  Object.freeze({ writes: false, target });
const writes = <Name extends RequestName>(target: Entry<Name>["target"]): Entry<Name> =>
  Object.freeze({ writes: true, target });

const segment = encodeURIComponent;
const EXACT = { e: "b64url" };

/** The address of a table, always with its namespace, so no name of a table is one of the server's own places. */
const tablePath = (table: string): string => `/${segment(table.includes(":") ? table : `default:${table}`)}`;

/** The server has other places of these names below a table: `regions`, and all that begin with `multiget`. */
const OTHER_PLACES = /^(?:regions$|multiget)/;

/** `row` in base64url, its first letter escaped where the server would take it for another place. */
function writtenRow(row: Buffer): string {
  const name = row.toString("base64url");
  return OTHER_PLACES.test(name) ? `%${name.charCodeAt(0).toString(16)}${name.slice(1)}` : name;
}

/** The address of a row that is written. An address without a key would be another request. */
function rowPath(table: string, row: Buffer): string {
  if (row.length === 0) throw new Error("A write names a row of at least one byte.");
  return `${tablePath(table)}/${writtenRow(row)}`;
}

function scanTarget({ table, limit, batchSize, versions, time, families = [], ...rest }: ScanRequest): Target {
  if (!(limit >= 1 && batchSize >= 1)) throw new Error("A scan is bounded in batches and in cells.");
  const { params, ...target } = get(`${tablePath(table)}/*`, { limit: String(limit), batchsize: String(batchSize) });
  if (versions !== undefined) params.set("maxversions", String(versions));
  if (time !== undefined) {
    params.set("starttime", time[0]);
    params.set("endtime", time[1]);
  }
  for (const family of families) params.append("column", family);
  if (rest.startRow !== undefined) params.set("startrow", rest.startRow);
  if (rest.endRow !== undefined) params.set("endrow", rest.endRow);
  if (rest.filter !== undefined) params.set("filter_b64", rest.filter.toString("base64url"));
  return { ...target, params };
}

export const HBASE_REQUESTS: { readonly [Name in RequestName]: Entry<Name> } = Object.freeze({
  version: reads<"version">(() => get("/version")),
  cluster: reads<"cluster">(() => get("/version/cluster")),
  status: reads<"status">(() => get("/status/cluster")),
  namespaces: reads<"namespaces">(() => get("/namespaces")),
  tables: reads<"tables">(({ namespace }) => get(`/namespaces/${segment(namespace)}/tables`)),
  schema: reads<"schema">(({ table }) => get(`${tablePath(table)}/schema`)),
  regions: reads<"regions">(({ table }) => get(`${tablePath(table)}/regions`)),
  scan: reads<"scan">(scanTarget),
  put: writes<"put">(({ table, row, column, value, timestamp }) => {
    const [key, name, bytes] = [row, column, value].map((each) => each.toString("base64"));
    // Written as text, so that a time stamp past 2^53 keeps its digits.
    const at = timestamp === undefined ? "" : `"timestamp":${timestamp},`;
    return {
      method: "POST",
      path: rowPath(table, row),
      params: new URLSearchParams(EXACT),
      body: `{"Row":[{"key":"${key}","Cell":[{"column":"${name}",${at}"$":"${bytes}"}]}]}`,
    };
  }),
  delete: writes<"delete">(({ table, row, column }) => ({
    method: "DELETE",
    path: `${rowPath(table, row)}${column === undefined ? "" : `/${column.toString("base64url")}`}`,
    params: new URLSearchParams(EXACT),
  })),
});

/** The table's entry for `request`, whose name says which form it has. */
const entryOf = (request: HBaseRequest): Entry<RequestName> => {
  if (!Object.hasOwn(HBASE_REQUESTS, request.name)) throw new Error("The table of requests has no such request.");
  return HBASE_REQUESTS[request.name] as Entry<RequestName>;
};

export const writesOf = (request: HBaseRequest): boolean => entryOf(request).writes;

export const targetOf = (request: HBaseRequest): Target => entryOf(request).target(request as never);

/** The longest path and query of one request. */
const MAX_ADDRESS = 16_384;

/** Whether `request` has an address that is short enough to be sent. */
export function fits(request: HBaseRequest): boolean {
  const { path, params } = targetOf(request);
  return path.length + 1 + params.toString().length <= MAX_ADDRESS;
}
