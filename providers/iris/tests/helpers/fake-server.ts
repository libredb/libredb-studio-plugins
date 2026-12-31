/**
 * An in-process HTTP server in the place of InterSystems IRIS and its web server. Its answers are written by hand, and
 * none was taken from a server.
 *
 * A test hands it the values a statement has, and it writes them as the API does: the inner form of each for a
 * statement as typed, where a null number is 0, and the text of each for the package's second read. It takes the mark
 * of a run off before it looks, answers the catalog's questions from catalog.ts, records every request, and knows the
 * statements that are running, so a search for a mark and a CANCEL QUERY do what they say. It also knows which of the
 * statements changed something, with one function and one query that somebody stored (stored.ts).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { catalogAnswer } from "./catalog";
import { BASIC } from "./credentials";
import { firstForm, secondForm, type Shown, type Stored } from "./forms";
import { writes } from "./stored";

export interface Answer {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** An object is sent as JSON, a string as it is. */
  readonly body?: unknown;
}

/** The values of a statement: each column as `name TYPE`, and each cell as it is stored. */
export interface Table {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly Stored[])[];
  /** What the values of an enumeration among them are shown as. */
  readonly shown?: Shown;
}

export interface Recorded {
  readonly method: string;
  /** The path as it was sent, without its query. */
  readonly path: string;
  readonly max: string | undefined;
  /** The statement without the mark of a run. */
  readonly sql: string | undefined;
  /** The statement as it was sent. */
  readonly sent: string | undefined;
  readonly mark: string | undefined;
  readonly parameters: readonly unknown[] | undefined;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** Values, an answer, or a handler that may take the response over, to stall or break it. */
export type Handler = Table | Answer | ((request: Recorded, response: ServerResponse) => Table | Answer | undefined);

interface Running {
  readonly mark: string;
  readonly process: number;
  readonly id: number;
  readonly end: () => void;
}

export interface FakeServer {
  readonly port: number;
  readonly requests: Recorded[];
  /** The answers by statement; `root` is the root's. */
  readonly answers: Map<string, Handler>;
  readonly running: Running[];
  readonly sockets: { dialled: number; open: number };
  /** The name of a function and of a query that somebody stored, both of which write. */
  stored: string;
  /** Every statement that changed something, by itself or by what is stored, and whose change is still there. */
  readonly changed: string[];
  /** Every statement so far, without the marks and without what a stop asks. */
  executed(): string[];
  /** Every statement a stop asked for. */
  stopped(): string[];
  close(): Promise<void>;
}

const MARK = /\n\/\*#TAG (studio-[0-9a-f]{16}-[12]) \*\/$/;
const LOOKUP = /CURRENT_STATEMENTS c JOIN .* LIKE '%#TAG {3}(\S+) {3}\*%'$/;
const CANCEL = /^CANCEL QUERY (\d+) IDENTIFIED BY (\d+)$/;
const SECOND =
  /^WITH (?:([\s\S]*)\n, )?studio_rows(?: \([^)]*\))? AS \(([\s\S]*)\n\) SELECT ([^\n]*) FROM studio_rows(?: WHERE 1 = 0)?(?:\n([\s\S]*))?$/;

const isTable = (value: Table | Answer): value is Table => "rows" in value;

/** An answer of the API to a statement, `result` its result as JSON text. */
const ofApi = (result: string, errors: readonly unknown[] = []): Answer => ({
  body: `{"status":{"errors":${JSON.stringify(errors)},"summary":""},"console":[],"result":${result}}`,
});

/** An error as the API states one, with the status of a success. */
export const apiError = (words: string, code: number): Answer => ofApi("{}", [{ error: words, code, id: "x" }]);
export const sqlError = (code: number, message: string): Answer =>
  apiError(`ERROR #5540: SQLCODE: ${code} Message:  ${message}`, 5_540);
/** The answer to a statement without a result. */
export const DONE: Answer = ofApi("[]");
/** What the web server answers for itself. */
export const page = (status: number, body = ""): Answer => ({
  status,
  headers: { "content-type": "text/html; charset=utf-8" },
  body,
});

const partsOf = (column: string): { readonly name: string; readonly type: string } => {
  const at = column.lastIndexOf(" ");
  return { name: column.slice(0, at), type: column.slice(at + 1) };
};

/** One result set as JSON text. */
export function setOf({ columns, rows }: Table, write: (type: string, value: Stored, at: number) => string): string {
  const parts = columns.map(partsOf);
  const heads = parts.map(({ name, type }) => ({ name, type: type.startsWith("VECTOR") ? "VARCHAR(65535)" : type }));
  const cells = rows.map((row) => `[${row.map((value, at) => write(parts[at]?.type ?? "", value, at)).join(",")}]`);
  return `{"columns":${JSON.stringify(heads)},"content":[${cells.join(",")}]}`;
}

/** `table` as the API answers a statement for it, cut at `max` rows. */
export function tableAnswer(table: Table, max: number): Answer {
  const rows = table.rows.slice(0, max);
  try {
    return ofApi(`[${setOf({ ...table, rows }, firstForm)}]`);
  } catch (error) {
    const words = `ERROR #5002: ObjectScript error: ${(error as Error).message}`;
    // The two places an error may stand in: the status, and a whole answer in the place of the result.
    const failed = apiError(words, 5_002);
    return words.includes("VECTOR") ? failed : { body: String(ofApi(String(failed.body)).body).slice(0, -1) };
  }
}

export const root = (content: Readonly<Record<string, unknown>> = {}): Answer => ({
  body: {
    status: { errors: [], summary: "" },
    console: [],
    result: {
      content: {
        version: "IRIS for UNIX (Fictional Linux) 2026.3 (Build 1U)",
        id: "00000000-0000-0000-0000-000000000000",
        api: 8,
        features: [],
        namespaces: ["%SYS", "USER"],
        ...content,
      },
    },
  },
});

/**
 * Answers a statement only once it is cancelled, or `finish` is called with what it answers then. A write that is
 * cancelled leaves no change, or, with `stays`, the one it had made.
 */
export function runsUntilStopped(
  server: () => FakeServer,
  ended: Answer = sqlError(-456, "Cancelled by user"),
  stays = false,
) {
  const finish: ((answer: Answer) => void)[] = [];
  const handler: Handler = ({ mark = "", sql = "" }, response) => {
    const { running, changed } = server();
    const entry: Running = {
      mark,
      process: 100 + running.length,
      id: 1 + running.length,
      end: () => {
        if (!stays && changed.includes(sql)) changed.splice(changed.lastIndexOf(sql), 1);
        answer(ended);
      },
    };
    const answer = (given: Answer): void => {
      const at = running.indexOf(entry);
      if (at === -1) return;
      running.splice(at, 1);
      write(response, given);
    };
    running.push(entry);
    finish.push(answer);
    return undefined;
  };
  return { handler, finish: (answer: Answer) => finish.shift()?.(answer) };
}

function write(response: ServerResponse, { status = 200, headers = {}, body = "" }: Answer): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  response.end(typeof body === "string" ? body : JSON.stringify(body));
}

export async function fakeServer(
  answers: Readonly<Record<string, Handler>> = {},
  tls?: { readonly cert: string; readonly key: string },
): Promise<FakeServer> {
  const requests: Recorded[] = [];
  const running: Running[] = [];
  const changed: string[] = [];
  const its = { stored: "" };
  const handlers = new Map<string, Handler>(Object.entries({ root: root(), ...answers }));

  const find = (name: string, recorded: Recorded, response: ServerResponse): Table | Answer | undefined => {
    const handler =
      handlers.get(name) ?? catalogAnswer(recorded) ?? sqlError(-30, `Table '${name.slice(0, 200)}' not found`);
    return typeof handler === "function" ? handler(recorded, response) : handler;
  };

  const forStatement = (recorded: Recorded, response: ServerResponse): Answer | undefined => {
    const { sql = "", max = "" } = recorded;
    const most = /^[1-9]\d{0,17}$/.test(max) ? Number(max) : Number.POSITIVE_INFINITY;
    const lookup = LOOKUP.exec(sql);
    if (lookup !== null) {
      const rows = running
        .filter(({ mark }) => mark === lookup[1])
        .map(({ process, id }) => [String(process), String(id)]);
      return tableAnswer({ columns: ["ProcessID VARCHAR(50)", "SQLStatementID INTEGER"], rows }, most);
    }
    const cancel = CANCEL.exec(sql);
    if (cancel !== null) {
      running.find(({ process, id }) => process === Number(cancel[1]) && id === Number(cancel[2]))?.end();
      return DONE;
    }
    const second = handlers.has(sql) ? null : SECOND.exec(sql);
    if (second === null) {
      const found = find(sql, recorded, response);
      return found !== undefined && isTable(found) ? tableAnswer(found, most) : found;
    }
    const [, list, query = "", expressions = "", bound] = second;
    const typed = `${list === undefined ? "" : `WITH ${list} `}${query.replace(/ TOP ALL(?= )/, "")}${bound ?? ""}`;
    // A read for the columns alone leaves the bound behind the order out.
    const whole = expressions === "*" ? [...handlers.keys()].find((name) => name.startsWith(typed)) : typed;
    const found = find(whole ?? typed, recorded, response);
    if (found === undefined || !isTable(found)) return found;
    if (expressions === "*") return ofApi(`[${setOf({ ...found, rows: [] }, secondForm("*"))}]`);
    const forms = expressions.split(/ AS c\d+(?:, |$)/).slice(0, -1);
    const rows = found.rows.slice(0, most);
    const columns = found.columns.map((column, at) => `c${at + 1} ${partsOf(column).type}`);
    return ofApi(
      `[${setOf({ columns, rows }, (type, value, at) => secondForm(forms[at] ?? "", found.shown)(type, value))}]`,
    );
  };

  const listener = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(incoming.url ?? "", "http://server");
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const body = text === "" ? undefined : (JSON.parse(text) as { query: string; parameters: unknown[] });
    const recorded: Recorded = {
      method: incoming.method ?? "",
      path: url.pathname,
      max: url.searchParams.get("max") ?? undefined,
      sql: body?.query.replace(MARK, ""),
      sent: body?.query,
      mark: MARK.exec(body?.query ?? "")?.[1],
      parameters: body?.parameters,
      headers: incoming.headers as Recorded["headers"],
    };
    requests.push(recorded);
    if (recorded.headers.authorization !== `Basic ${BASIC}`) {
      write(response, page(401));
      return;
    }
    const isRoot = recorded.method === "GET" && url.pathname.endsWith("/api/atelier/");
    const isQuery =
      recorded.method === "POST" &&
      /\/api\/atelier\/v6\/[^/]+\/action\/query$/.test(url.pathname) &&
      url.searchParams.get("positional") === "1";
    if (isQuery && writes(recorded.sql ?? "", its.stored)) changed.push(recorded.sql ?? "");
    const answer = isRoot
      ? (find("root", recorded, response) as Answer | undefined)
      : isQuery
        ? forStatement(recorded, response)
        : page(404, "no such route");
    if (answer !== undefined) write(response, answer);
  };

  const handle = (incoming: IncomingMessage, response: ServerResponse): void => void listener(incoming, response);
  const server: Server = tls === undefined ? createServer(handle) : createTlsServer(tls, handle);
  const sockets = { dialled: 0, open: 0 };
  server.on("connection", (socket) => {
    sockets.dialled += 1;
    sockets.open += 1;
    socket.once("close", () => {
      sockets.open -= 1;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const isStop = (sql: string): boolean => LOOKUP.test(sql) || CANCEL.test(sql);
  const statements = (): string[] => requests.flatMap(({ sql }) => (sql === undefined ? [] : [sql]));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    answers: handlers,
    running,
    sockets,
    changed,
    get stored() {
      return its.stored;
    },
    set stored(name) {
      its.stored = name;
    },
    executed: () => statements().filter((sql) => !isStop(sql)),
    stopped: () => statements().filter(isStop),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
