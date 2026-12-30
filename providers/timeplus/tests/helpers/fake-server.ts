/**
 * An in-process HTTP server in Proton's place. It answers what a test hands it for a statement, records every request,
 * keeps the reads a test leaves open and ends one when it is told to by a `KILL QUERY`, as Proton does.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";

export interface Answer {
  readonly status?: number;
  /** The format the server says it writes; null for an answer that names none. */
  readonly format?: string | null;
  readonly headers?: Readonly<Record<string, string>>;
  readonly text?: string;
}

export interface Recorded {
  readonly method: string;
  readonly path: string;
  /** The statement, which is the body. */
  readonly sql: string;
  readonly params: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

/** An answer, one per request, or a handler that may take the response over, to stall or break it. */
export type Handler = Answer | ((request: Recorded, response: ServerResponse) => Answer | undefined);

export interface FakeServer {
  readonly port: number;
  readonly requests: Recorded[];
  /** The answers by statement; a name that ends in `*` is for every statement that begins so. */
  readonly answers: Map<string, Handler>;
  /** The reads that are open, by the name each was sent with. */
  readonly running: Map<string, ServerResponse>;
  readonly sockets: { dialled: number; open: number };
  /** The statements it was sent, without what every open asks and what is asked of a read that runs. */
  executed(): string[];
  /** The names of the statements it was told to end. */
  killed(): string[];
  close(): Promise<void>;
}

export const OPENING =
  "SELECT version() AS version, get_setting('readonly') AS level, get_setting('query_mode') AS query_mode";

const headOf = (columns: readonly string[]): string =>
  JSON.stringify(
    columns.map((column) => {
      const at = column.indexOf(" ");
      return { name: column.slice(0, at), type: column.slice(at + 1) };
    }),
  );

/** The start of an answer as Proton writes one, up to its first row; a column is `name type`. */
export const start = (columns: readonly string[]): string => `{\n\t"meta": ${headOf(columns)},\n\n\t"data":\n\t[`;
const written = (rows: readonly (readonly unknown[])[]): string =>
  rows.map((row) => `\n\t\t${JSON.stringify(row)}`).join(",");
export const rowsText = written;
/** What stands behind the rows. */
export const finish = (count: number, more = ""): string =>
  `\n\t],\n\n\t"rows": ${count},\n\n${more}\t"statistics": {"elapsed": 0.001}\n}\n`;
export const exceptionText = (code: number, words: string, name = "NAME"): string =>
  `Code: ${code}. DB::Exception: ${words} (${name}) (version 3.0.33)`;

/** A whole list of rows. */
export function table(columns: readonly string[], rows: readonly (readonly unknown[])[] = []): Answer {
  return { text: `${start(columns)}${written(rows)}${finish(rows.length)}` };
}

export const errorAnswer = (status: number, code: number, words: string, name?: string): Answer => ({
  status,
  format: null,
  text: `${exceptionText(code, words, name)}\n`,
});

/** What every statement without rows is answered. */
export const done: Answer = { format: null, text: "" };

export const opening = (version = "3.0.33", level = 0, mode = "snapshot"): Answer =>
  table(["version string", "level uint8", "query_mode string"], [[version, level, mode]]);

/** What the server is asked of a read that runs, and its answer. */
export const COUNTED = "SELECT ProfileEvents['StreamingSelectQuery'] AS live FROM system.processes*";
export const counted = (live: number): Answer => table(["live uint64"], [[String(live)]]);

const INFO: Answer = { text: '{"build":{"edition":"oss","version":"v3.0.33"},"server":{}}' };

const KILL = /^KILL QUERY WHERE query_id = '([^']*)' SYNC$/;

const headersOf = ({ params }: Recorded, { format = "JSONCompact", headers = {} }: Answer) => ({
  "content-type": "application/json; charset=UTF-8",
  "x-timeplus-query-id": params.query_id ?? "",
  ...(format === null ? {} : { "x-timeplus-format": format }),
  ...headers,
});

export async function fakeServer(
  answers: Readonly<Record<string, Handler>> = {},
  tls?: { readonly cert: string; readonly key: string },
): Promise<FakeServer> {
  const requests: Recorded[] = [];
  const running = new Map<string, ServerResponse>();
  const handlers = new Map<string, Handler>(
    Object.entries({ [OPENING]: opening(), "/proton/info": INFO, [COUNTED]: counted(0), ...answers }),
  );

  /** Ends the read of this name, as Proton does: with an error behind its rows. */
  const kill = (id: string): Answer => {
    const response = running.get(id);
    if (response === undefined) return done;
    running.delete(id);
    response.end(finish(0, `\t"exception": ${JSON.stringify(exceptionText(394, "Query was cancelled"))},\n\n`));
    return table(["kill_status string", "query_id string"], [["finished", id]]);
  };

  const handlerOf = (name: string): Handler => {
    const begins = [...handlers.keys()].find((each) => each.endsWith("*") && name.startsWith(each.slice(0, -1)));
    const found = handlers.get(name) ?? (begins === undefined ? undefined : handlers.get(begins));
    const killed = KILL.exec(name)?.[1];
    return found ?? (killed === undefined ? errorAnswer(400, 62, `no answer for ${name}`) : kill(killed));
  };

  const listener = async (incoming: IncomingMessage, response: ServerResponse): Promise<void> => {
    const parts: Buffer[] = [];
    try {
      for await (const part of incoming) parts.push(part as Buffer);
    } catch {
      return;
    }
    const url = new URL(incoming.url ?? "", "http://server");
    const recorded: Recorded = {
      method: incoming.method ?? "",
      path: url.pathname,
      sql: Buffer.concat(parts).toString("utf8"),
      params: Object.fromEntries(url.searchParams),
      headers: incoming.headers as Recorded["headers"],
    };
    requests.push(recorded);
    const handler = handlerOf(recorded.path === "/" ? recorded.sql : recorded.path);
    const answer = typeof handler === "function" ? handler(recorded, response) : handler;
    if (answer === undefined) {
      // Proton lists a read until its end.
      const id = recorded.params.query_id ?? "";
      if (!response.writableEnded && !response.destroyed) running.set(id, response);
      return;
    }
    response.writeHead(answer.status ?? 200, headersOf(recorded, answer));
    response.end(answer.text ?? "");
  };
  const onRequest = (incoming: IncomingMessage, response: ServerResponse): void => void listener(incoming, response);
  const options = { maxHeaderSize: 4 * 1_048_576 };
  const server: Server = tls === undefined ? createServer(options, onRequest) : createTlsServer(tls, onRequest);
  const sockets = { dialled: 0, open: 0 };
  server.on("connection", (socket) => {
    sockets.dialled += 1;
    sockets.open += 1;
    socket.once("close", () => {
      sockets.open -= 1;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    answers: handlers,
    running,
    sockets,
    executed: () =>
      requests
        .filter(({ path, sql }) => path === "/" && sql !== OPENING && !sql.startsWith(COUNTED.slice(0, -1)))
        .map(({ sql }) => sql),
    killed: () => requests.flatMap(({ sql }) => KILL.exec(sql)?.[1] ?? []),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** A read that writes its head and `rows`, then `more` parts every `everyMs`, and never ends by itself. */
export function endless(
  columns: readonly string[],
  { rows = [], everyMs, more = [] }: { rows?: unknown[][]; everyMs?: number; more?: unknown[][] } = {},
): Handler {
  return (request, response) => {
    response.writeHead(200, headersOf(request, {}));
    response.write(`${start(columns)}${written(rows)}`);
    let sent = rows.length;
    const timer =
      everyMs === undefined
        ? undefined
        : setInterval(() => {
            if (more.length === 0 || response.writableEnded || response.destroyed) return clearInterval(timer);
            response.write(`${sent === 0 ? "" : ","}${written(more)}`);
            sent += more.length;
          }, everyMs);
    response.once("close", () => clearInterval(timer));
    return undefined;
  };
}

/** `answer`, only after `ms`. */
export const after =
  (ms: number, answer: Answer): Handler =>
  (request, response) => {
    setTimeout(() => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(answer.status ?? 200, headersOf(request, answer));
      response.end(answer.text ?? "");
    }, ms);
    return undefined;
  };

/** Never answers. */
export const silent: Handler = () => undefined;
