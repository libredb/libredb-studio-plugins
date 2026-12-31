/**
 * An in-process REST server: a few tables in memory behind the routes the package asks for, answering in the forms the
 * live servers answered in (tests/fixtures). It reads a scan's members and its filters itself, counts its requests, and
 * a test can take one over to refuse, hold or break it. A request it does not know is kept as a fault, which fails the
 * test that made it.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { type KeyOf, readFilter } from "./filter-reader";

export interface Answer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** A text is sent as it is, anything else as JSON. */
  readonly body?: unknown;
}

export interface Recorded {
  readonly method: string;
  /** The path as it was sent, without the query. */
  readonly path: string;
  readonly query: URLSearchParams;
  /** The method, the path and the query. */
  readonly target: string;
  readonly text: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

export interface StoredCell extends KeyOf {
  /** Its digits. */
  readonly timestamp: string;
  readonly value: Buffer;
}

export interface Table {
  readonly families: readonly string[];
  readonly settings?: Readonly<Record<string, string>>;
  cells: StoredCell[];
  disabled?: boolean;
  regions?: readonly object[];
}

/** Answers a request in the server's place, or takes the response over by answering `null`; undefined leaves it. */
export type TakeOver = (request: Recorded, response: ServerResponse) => Answer | null | undefined | Promise<Answer>;

export interface HBaseServer {
  readonly port: number;
  readonly requests: Recorded[];
  readonly tables: Map<string, Table>;
  readonly namespaces: string[];
  readonly faults: string[];
  readonly sockets: { dialled: number; open: number };
  status: object;
  take: TakeOver | undefined;
  /** Puts a cell as another client would. */
  seed(table: string, row: Bytes, column: Bytes, value: Bytes, timestamp?: string): void;
  /** The targets asked for so far, in order. */
  asked(): string[];
  /** How many requests that write arrived. */
  writes(): number;
  close(): Promise<void>;
}

export type Bytes = string | Buffer;
const bytesOf = (value: Bytes): Buffer => (typeof value === "string" ? Buffer.from(value, "utf8") : value);

/** What the server puts into the body of a refusal, which no text of the package may repeat. */
export const MARKED = "marked-name-of-the-server";
const TRACE = `org.apache.hadoop.hbase.${MARKED}: ${MARKED}\n\tat java.base/java.lang.Thread.run(Thread.java:840)`;

const base64 = (bytes: Buffer): string => bytes.toString("base64");
/** The order of HBase: by row, family and qualifier, the newest first. */
export function inOrder(left: StoredCell, right: StoredCell): number {
  return (
    Buffer.compare(left.row, right.row) ||
    Buffer.compare(left.family, right.family) ||
    Buffer.compare(left.qualifier, right.qualifier) ||
    (BigInt(left.timestamp) > BigInt(right.timestamp) ? -1 : 1)
  );
}
function splitColumn(column: Buffer): Pick<StoredCell, "family" | "qualifier"> {
  const colon = column.indexOf(0x3a);
  return colon === -1
    ? { family: column, qualifier: Buffer.alloc(0) }
    : { family: column.subarray(0, colon), qualifier: column.subarray(colon + 1) };
}

export const STATUS = Object.freeze({
  regions: 2,
  requests: 5,
  averageLoad: 2,
  LiveNodes: [
    {
      name: "server-1:16020",
      startCode: 1_700_000_000_000,
      requests: 5,
      heapSizeMB: 60,
      maxHeapSizeMB: 700,
      Region: [
        region("hbase:meta,,1", 1, 1),
        region("orders,,1700000000001.0123456789abcdef0123456789abcdef.", 3, 2),
        region("orders,a,b,1700000000001.1123456789abcdef0123456789abcdef.", 4, 0),
        region("shop:orders,,1700000000001.2123456789abcdef0123456789abcdef.", 1, 0),
      ],
    },
  ],
  DeadNodes: [],
});
export function region(name: string, storefileSizeMB: number, memStoreSizeMB: number): object {
  return { name: Buffer.from(name).toString("base64"), stores: 1, storefiles: 1, storefileSizeMB, memStoreSizeMB };
}

export interface ServerTls {
  readonly cert: string;
  readonly key: string;
  readonly ca?: string;
  readonly requestCert?: boolean;
  readonly rejectUnauthorized?: boolean;
}

export async function hbaseServer(tls?: ServerTls): Promise<HBaseServer> {
  const tables = new Map<string, Table>([
    ["orders", { families: ["d", "e"], settings: { VERSIONS: "3" }, cells: [] }],
    ["shop:orders", { families: ["d"], cells: [] }],
    ["hbase:meta", { families: ["info"], cells: [] }],
  ]);
  const namespaces = ["shop", "hbase", "default"];
  const requests: Recorded[] = [];
  const faults: string[] = [];
  const sockets = { dialled: 0, open: 0 };
  let clock = 1_700_000_000_000;

  function add(table: Table, cell: StoredCell): void {
    const same = table.cells.findIndex(
      (each) =>
        each.row.equals(cell.row) &&
        each.family.equals(cell.family) &&
        each.qualifier.equals(cell.qualifier) &&
        each.timestamp === cell.timestamp,
    );
    if (same === -1) table.cells.push(cell);
    else table.cells[same] = cell;
    table.cells.sort(inOrder);
  }

  function number(query: URLSearchParams, name: string): number | undefined {
    const value = query.get(name);
    return value === null ? undefined : Number(value);
  }

  function scan(table: Table, { query }: Recorded): Answer {
    if (table.disabled === true) return { status: 500, body: TRACE };
    const known = [
      "limit",
      "batchsize",
      "maxversions",
      "starttime",
      "endtime",
      "column",
      "startrow",
      "endrow",
      "filter_b64",
    ];
    const [limit, batchSize] = [number(query, "limit"), number(query, "batchsize")];
    if (limit === undefined || batchSize === undefined || [...query.keys()].some((name) => !known.includes(name))) {
      throw new Error("the double knows no scan without a bound, and no other member");
    }
    const written = query.get("filter_b64");
    const filter = written === null ? undefined : readFilter(Buffer.from(written, "base64url"));
    const [start, end] = [query.get("startrow"), query.get("endrow")].map((row) =>
      row === null ? null : bytesOf(row),
    );
    const [from, to] = [query.get("starttime"), query.get("endtime")];
    const families = query.getAll("column");
    if (families.some((family) => !table.families.includes(family))) return { status: 500, body: TRACE };
    const batches: { row: Buffer; cells: string[] }[] = [];
    let last: StoredCell | undefined;
    let versions = 0;
    for (const cell of table.cells) {
      if (start !== null && start !== undefined && Buffer.compare(cell.row, start) < 0) continue;
      if (end !== null && end !== undefined && Buffer.compare(cell.row, end) >= 0) break;
      if (families.length > 0 && !families.includes(cell.family.toString("utf8"))) continue;
      if (from !== null && BigInt(cell.timestamp) < BigInt(from)) continue;
      if (to !== null && BigInt(cell.timestamp) >= BigInt(to)) continue;
      const verdict = filter?.test(cell) ?? "pass";
      if (verdict === "end") break;
      if (verdict === "skip") continue;
      const sameColumn =
        last !== undefined &&
        last.row.equals(cell.row) &&
        last.family.equals(cell.family) &&
        last.qualifier.equals(cell.qualifier);
      versions = sameColumn ? versions + 1 : 1;
      last = cell;
      if (versions > (number(query, "maxversions") ?? 1)) continue;
      let batch = batches.at(-1);
      if (batch === undefined || !batch.row.equals(cell.row) || batch.cells.length === batchSize) {
        if (batches.length === limit) break;
        batch = { row: cell.row, cells: [] };
        batches.push(batch);
      }
      const column = base64(Buffer.concat([cell.family, Buffer.from(":"), cell.qualifier]));
      const value = filter?.namesAlone === true ? "" : base64(cell.value);
      batch.cells.push(`{"column":"${column}","timestamp":${cell.timestamp},"$":"${value}"}`);
    }
    const rows = batches.map(({ row, cells }) => `{"key":"${base64(row)}","Cell":[${cells.join(",")}]}`);
    return { body: `{"Row":[${rows.join(",")}]}` };
  }

  function change(table: Table | undefined, { method, query, text }: Recorded, written: readonly string[]): Answer {
    if (query.get("e") !== "b64url") throw new Error("the double takes a row in base64url alone");
    if (table === undefined) return { status: 404, body: TRACE };
    const [row = Buffer.alloc(0), column] = written.map((each) => Buffer.from(decodeURIComponent(each), "base64url"));
    clock += 1;
    if (method === "DELETE") {
      const colon = column?.includes(0x3a) === true;
      const named = column === undefined ? undefined : splitColumn(column);
      table.cells = table.cells.filter(
        (cell) =>
          !cell.row.equals(row) ||
          BigInt(cell.timestamp) > BigInt(clock) ||
          (named !== undefined &&
            (!cell.family.equals(named.family) || (colon && !cell.qualifier.equals(named.qualifier)))),
      );
      return { body: "" };
    }
    const cells = JSON.parse(text) as { Row: { key: string; Cell: { column: string; $: string }[] }[] };
    const [only] = cells.Row;
    const [cell] = only?.Cell ?? [];
    if (only === undefined || cell === undefined) throw new Error("the double takes a put of one cell");
    if (!Buffer.from(only.key, "base64").equals(row)) throw new Error("the address and the body name two rows");
    const { family, qualifier } = splitColumn(Buffer.from(cell.column, "base64"));
    if (!table.families.includes(family.toString("utf8"))) return { status: 404, body: TRACE };
    const timestamp = /"timestamp":(\d+),/.exec(text)?.[1] ?? String(clock);
    add(table, { row, family, qualifier, timestamp, value: Buffer.from(cell.$, "base64") });
    return { body: "" };
  }

  function answer(request: Recorded): Answer {
    const parts = request.path.split("/").slice(1).map(decodeURIComponent);
    const [first = "", second = "", third] = parts;
    const name = first.replace(/^default:/, "");
    const tableAt = (): Table | undefined => {
      if (!first.includes(":")) throw new Error("the double takes a table with its namespace alone");
      return tables.get(name);
    };
    if (request.method === "GET") {
      if (request.path === "/version")
        return { body: { JVM: "", OS: "", REST: "0.0.3", Server: "", Version: "2.6.7" } };
      if (request.path === "/version/cluster") return { body: { Version: "2.6.7" } };
      if (request.path === "/status/cluster") return { body: double.status };
      if (request.path === "/namespaces") return { body: { Namespace: namespaces } };
      if (first === "namespaces" && third === "tables") {
        if (!namespaces.includes(second)) return { status: 500, body: TRACE };
        const names = [...tables.keys()].map((name) => (name.includes(":") ? name.split(":") : ["default", name]));
        return { body: { table: names.filter(([of]) => of === second).map(([, name]) => ({ name })) } };
      }
      const table = tableAt();
      if (parts.length === 2 && request.path.endsWith("/*")) {
        return table === undefined ? { status: 404, body: TRACE } : scan(table, request);
      }
      if (parts.length === 2 && second === "schema") {
        if (table === undefined) return { status: 404, body: TRACE };
        const families = table.families.map((name) => ({ name, VERSIONS: "1", ...table.settings }));
        return { body: { name, ColumnSchema: families, IS_META: "false" } };
      }
      if (parts.length === 2 && second === "regions") {
        const only = {
          id: 1_700_000_000_001,
          startKey: "",
          endKey: "",
          location: "server-1:16020",
          name: `${name},,1`,
        };
        return { body: { name, Region: table?.regions ?? [only] } };
      }
    }
    const written = request.path.split("/").slice(2);
    // As the server does, which knows its places by the letters that were sent.
    if (request.method !== "GET" && /^(?:regions$|multiget)/.test(written[0] ?? "")) return { status: 405 };
    if (request.method === "DELETE" && (written.length === 1 || written.length === 2)) {
      return change(tableAt(), request, written);
    }
    if (request.method === "POST" && written.length === 1) return change(tableAt(), request, written);
    throw new Error("the double knows no such request");
  }

  const listener = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of incoming) chunks.push(chunk as Buffer);
    } catch {
      return;
    }
    const target = incoming.url ?? "";
    const [path = "", query = ""] = target.split("?");
    const recorded: Recorded = {
      method: incoming.method ?? "",
      path,
      query: new URLSearchParams(query),
      target: `${incoming.method} ${target}`,
      text: Buffer.concat(chunks).toString("utf8"),
      headers: incoming.headers as Recorded["headers"],
    };
    requests.push(recorded);
    let given: Answer | null | undefined;
    try {
      given = await double.take?.(recorded, response);
      if (given === undefined) given = answer(recorded);
    } catch (error) {
      faults.push(`${recorded.target}: ${String(error)}`);
      given = { status: 400, body: TRACE };
    }
    if (given === null) return;
    const { status = 200, headers = {}, body = "" } = given;
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const server: Server = tls === undefined ? createServer(listener) : createTlsServer(tls, listener);
  // The server keeps an idle connection for longer than a test runs, and a runtime's own few seconds end one.
  server.keepAliveTimeout = 200_000;
  server.on("connection", (socket) => {
    sockets.dialled += 1;
    sockets.open += 1;
    socket.once("close", () => {
      sockets.open -= 1;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const double: HBaseServer = {
    port: (server.address() as AddressInfo).port,
    requests,
    tables,
    namespaces,
    faults,
    sockets,
    status: STATUS,
    take: undefined,
    seed(name, row, column, value, timestamp) {
      const table = tables.get(name);
      if (table === undefined) throw new Error("the double has no such table");
      clock += 1;
      const cell = { row: bytesOf(row), ...splitColumn(bytesOf(column)), value: bytesOf(value) };
      add(table, { ...cell, timestamp: timestamp ?? String(clock) });
    },
    asked: () => requests.map(({ target }) => target),
    writes: () => requests.filter(({ method }) => method !== "GET").length,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  return double;
}
