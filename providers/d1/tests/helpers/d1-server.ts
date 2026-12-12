/**
 * A stand-in for Cloudflare's D1 REST API on a loopback listener, for the package's tests: it answers
 * `POST /client/v4/accounts/{account_id}/d1/database/{database_id}/raw` in the shape Cloudflare's API reference
 * documents (https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/raw/), and records every
 * request it is sent.
 *
 * Its answers are written from that reference, never captured from a live account: no live D1 database has been
 * measured yet, which docs/d1.md says.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** One statement's entry of a `/raw` answer's `result` array. */
export interface RawResult {
  readonly results: { readonly columns: readonly string[]; readonly rows: readonly (readonly unknown[])[] };
  readonly meta: Readonly<Record<string, unknown>>;
  readonly success: boolean;
}

/** What the stand-in answers one request with: a status and a body text. */
export interface Answer {
  readonly status: number;
  readonly body: string;
}

/** One request the stand-in received. */
export interface Received {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

/** The documented `meta` of one statement, with `overrides` over it. */
function meta(overrides: Readonly<Record<string, unknown>> = {}): Readonly<Record<string, unknown>> {
  return {
    changed_db: false,
    changes: 0,
    duration: 0.2,
    last_row_id: 0,
    rows_read: 0,
    rows_written: 0,
    served_by_colo: "LHR",
    served_by_primary: true,
    served_by_region: "EEUR",
    size_after: 16384,
    timings: { sql_duration_ms: 0.2 },
    ...overrides,
  };
}

/** One statement's result: its columns and rows, with `meta` overrides. */
export function result(
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
  metaOverrides: Readonly<Record<string, unknown>> = {},
): RawResult {
  return { results: { columns, rows }, meta: meta(metaOverrides), success: true };
}

/** A 200 answer holding `results`, one per statement, in Cloudflare's envelope. */
export function ok(results: readonly RawResult[]): Answer {
  return { status: 200, body: JSON.stringify({ errors: [], messages: [], result: results, success: true }) };
}

/** A failed answer of `status` whose envelope holds `errors`. */
export function failed(status: number, errors: readonly { code: number; message: string }[]): Answer {
  return { status, body: JSON.stringify({ errors, messages: [], result: null, success: false }) };
}

export interface D1Server {
  readonly port: number;
  readonly received: Received[];
  /** What the next requests are answered with; each request answers through `answer`. */
  answer: (request: Received) => Answer;
  close(): Promise<void>;
}

async function bodyOf(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text === "" ? undefined : (JSON.parse(text) as unknown);
}

/** Starts the stand-in on 127.0.0.1 at a free port. */
export async function startD1Server(): Promise<D1Server> {
  const received: Received[] = [];
  const state: { answer: (request: Received) => Answer } = { answer: () => ok([]) };
  const server: Server = createServer((request, response) => {
    void bodyOf(request).then((body) => {
      const entry: Received = {
        method: request.method ?? "",
        path: request.url ?? "",
        authorization: request.headers.authorization,
        body,
      };
      received.push(entry);
      const { status, body: text } = state.answer(entry);
      response.writeHead(status, { "content-type": "application/json" });
      response.end(text);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    received,
    get answer() {
      return state.answer;
    },
    set answer(next) {
      state.answer = next;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
