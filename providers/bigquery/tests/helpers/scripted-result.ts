/**
 * The served record over a script of answers: each request for a page takes the next one, a text in parts as they are
 * named, and every request, every byte that was read of an answer and every answer let go of is recorded.
 */
import {
  type BatchLimit,
  encodedRowBytes,
  type ExecuteAnswer,
  type ProviderImpl,
  type ResultSource,
} from "@libredb/provider-sdk/calls";
import type { TextRequestInParts, TextTransportWithParts } from "@libredb/provider-sdk/net";
import { bigqueryProviderImpl } from "../../src/provider";
import { createBigQueryTransport } from "../../src/transport";
import { BigQueryTransportFailure } from "../../src/transport-failures";
import { jsonAnswer } from "./auth-fakes";
import { type LegacyView, legacyView, served } from "./served";

export const MIB = 1_048_576;

/** One answer: its text, or a function of its place in it, and how it comes. */
export interface Scripted {
  readonly text: string;
  readonly status?: number;
  /** The size of its parts. */
  readonly part?: number;
  /** Fails after its last part, where it does not end. */
  readonly breaks?: Error;
  /** Called once the request came, before it is answered. */
  readonly asked?: () => void;
  /** Called as its end is read. */
  readonly ended?: () => void;
  /** Whether nothing but its signal, or its close, ends it. */
  readonly never?: boolean;
}

export interface Asked {
  readonly method: string;
  readonly url: URL;
  readonly body: Record<string, unknown> | undefined;
  /** The bytes that were read of the answer. */
  taken: number;
  isClosed: boolean;
  readonly signal: AbortSignal;
}

const FIELDS = [
  { name: "id", type: "INTEGER" },
  { name: "t", type: "STRING" },
];

/** A row of `FIELDS` as BigQuery writes it. */
export const wireRow = (id: number, text = ""): string => `{"f":[{"v":"${id}"},{"v":${JSON.stringify(text)}}]}`;

/** A page as BigQuery writes it: what it billed and whether it is complete stand behind the rows. */
export function pageText(rows: readonly string[], { token, total, before = {}, after = {} }: PageMembers = {}): string {
  const head = {
    kind: "bigquery#queryResponse",
    schema: { fields: FIELDS },
    jobReference: { projectId: "p", jobId: "j1", location: "EU" },
    ...(total === undefined ? {} : { totalRows: String(total) }),
    ...(token === undefined ? {} : { pageToken: token }),
    ...before,
  };
  const tail = { totalBytesProcessed: "1024", jobComplete: true, cacheHit: false, totalBytesBilled: "2048", ...after };
  return `${JSON.stringify(head).slice(0, -1)},"rows":[${rows.join(",")}],${JSON.stringify(tail).slice(1)}`;
}

interface PageMembers {
  readonly token?: string;
  readonly total?: number;
  readonly before?: Record<string, unknown>;
  readonly after?: Record<string, unknown>;
}

export interface Session {
  readonly view: LegacyView;
  readonly asked: Asked[];
  /** The jobs that were cancelled, by the path of the request. */
  readonly cancelled: string[];
  /** How many answers hold their connection. */
  open(): number;
  execute(signal?: AbortSignal): Promise<ExecuteAnswer>;
}

/** A session whose statement and its later pages are answered by `script`, in order. */
export async function sessionOver(script: readonly Scripted[]): Promise<Session> {
  const left = [...script];
  const asked: Asked[] = [];
  const cancelled: string[] = [];
  let open = 0;
  const createTransport = (): TextTransportWithParts => {
    const ends = new Set<(error: Error) => void>();
    return {
      async request(request) {
        const { pathname } = new URL(request.url);
        if (pathname.endsWith("/cancel")) cancelled.push(pathname);
        if (pathname.endsWith("/datasets")) return jsonAnswer({ datasets: [] });
        return jsonAnswer({ jobComplete: true });
      },
      async requestInParts(request: TextRequestInParts) {
        const answer = left.shift();
        if (answer === undefined) throw new Error(`no answer is left for ${request.url}`);
        const entry: Asked = {
          method: request.method,
          url: new URL(request.url),
          body: request.body === undefined ? undefined : (JSON.parse(request.body) as Record<string, unknown>),
          signal: request.signal,
          taken: 0,
          isClosed: false,
        };
        asked.push(entry);
        open += 1;
        const over = Promise.withResolvers<never>();
        over.promise.catch(() => undefined);
        const stop = (): void => over.reject(new BigQueryTransportFailure("aborted", "The request was cancelled"));
        request.signal.addEventListener("abort", stop, { once: true });
        if (request.signal.aborted) stop();
        ends.add(over.reject);
        answer.asked?.();
        const bytes = Buffer.from(answer.text);
        const { part = 50_000, breaks, never = false } = answer;
        const read = async (): Promise<Buffer | null> => {
          await Promise.race([over.promise, Promise.resolve()]);
          if (entry.taken < bytes.length) {
            const piece = bytes.subarray(entry.taken, entry.taken + part);
            entry.taken += piece.length;
            return piece;
          }
          if (never) return over.promise;
          if (breaks !== undefined) throw breaks;
          answer.ended?.();
          open -= 1;
          return null;
        };
        return {
          status: answer.status ?? 200,
          contentType: "application/json",
          retryAfter: null,
          read,
          rest: async (most) => {
            if (bytes.length > most) throw new Error(`more than ${most} bytes`);
            return answer.text;
          },
          close: () => {
            entry.isClosed = true;
            open -= 1;
            stop();
          },
        };
      },
      close: () => {
        for (const end of ends) end(new BigQueryTransportFailure("aborted", "The connection was closed"));
      },
    };
  };
  const impl = served(
    bigqueryProviderImpl((project, creds, egress, metadata, env) =>
      createBigQueryTransport(project, creds, egress, metadata, env, createTransport),
    ),
  ) as ProviderImpl<unknown>;
  const view = legacyView(impl, { connection: { database: "my-proj", password: `ya29.${crypto.randomUUID()}` } });
  await view.connect();
  return {
    view,
    asked,
    cancelled,
    open: () => open,
    execute: (signal = new AbortController().signal) =>
      impl.console.execute(
        view.handle(),
        { statement: "SELECT id, t FROM x", page: { unlimited: true } },
        { deadline: Date.now() + 60_000, signal, env: { get: () => undefined } },
      ),
  };
}

export const LIMIT: BatchLimit = {
  maxRows: 1_000_000,
  maxBytes: 64 * MIB,
  measure: encodedRowBytes,
  readsNextRowBytes: true,
};

/** Every row of `source` to its end, and the sizes it announced, each after how many rows. */
export async function allOf(source: ResultSource) {
  const rows: (readonly unknown[])[] = [];
  const announced: { readonly after: number; readonly bytes: number }[] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- each pull answers the rows after the one before.
    const batch = await source.next(LIMIT);
    rows.push(...batch.rows);
    if (batch.nextRowBytes !== undefined) announced.push({ after: rows.length, bytes: batch.nextRowBytes });
    done = batch.done;
  }
  return { rows, announced };
}
