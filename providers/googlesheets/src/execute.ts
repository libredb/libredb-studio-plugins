/**
 * One run of the editor's text. A result that ends with its first part is answered whole; any other is read as Studio
 * asks for its rows. A request that fails on the way ends the run as a failure, whatever was shown before, and a bound
 * of the package's own ends it as a result that says so.
 */
import { createHash } from "node:crypto";
import {
  type CallContext,
  type ExecuteAnswer,
  type PageBound,
  readerSource,
  rowsSource,
  type SourceEnd,
} from "@libredb/provider-sdk/calls";
import type { Client } from "./client";
import { type Part, type Shape, SheetReader } from "./reader";
import { type RefreshingValue, signalOf } from "./refresh";
import { readRequest } from "./request";
import type { Runs } from "./runs";
import type { Held } from "./spreadsheets";

/** The results whose first page is remembered. */
const MAX_PAGES = 64;

/** What the first page of each result was read from, by the digest of its request. */
export class PageMemory {
  private readonly shapes = new Map<string, Shape>();

  before(request: string): Shape | undefined {
    return this.shapes.get(request);
  }

  remember(request: string, shape: Shape): void {
    this.shapes.delete(request);
    this.shapes.set(request, shape);
    if (this.shapes.size > MAX_PAGES) this.shapes.delete(this.shapes.keys().next().value as string);
  }
}

export interface RunSession {
  readonly client: Client;
  readonly spreadsheets: RefreshingValue<Held>;
  readonly runs: Runs;
  readonly pages: PageMemory;
  readonly statementTimeoutMs: number | undefined;
}

export interface RunInput {
  readonly session: RunSession;
  readonly statement: string;
  readonly page: PageBound;
  readonly runId: string | undefined;
  readonly ctx: CallContext;
}

export async function runStatement({
  session,
  statement,
  page,
  runId,
  ctx,
}: RunInput): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  const { client, spreadsheets, runs, pages, statementTimeoutMs = Number.POSITIVE_INFINITY } = session;
  const request = readRequest(statement);
  const { offset, limit } = "unlimited" in page ? { offset: 0, limit: undefined } : page;
  const digest = createHash("sha256").update(statement).digest("base64");
  const run = runs.start(runId, ctx.signal);
  const signal = AbortSignal.any([ctx.signal, run.signal]);
  // The time of a statement bounds the answer; the rows after it have the time of the call.
  let deadline = Math.min(ctx.deadline, Date.now() + statementTimeoutMs);
  let isRead = false;
  try {
    const reader = new SheetReader({
      request,
      offset,
      limit,
      spreadsheets,
      send: (each) => client.send(each, { signal, deadline }),
      signal: () => signalOf({ signal, deadline }),
      before: offset === 0 ? undefined : pages.before(digest),
    });
    await reader.open();
    if (offset === 0) pages.remember(digest, reader.shape);
    let first: Part | undefined = await reader.next();
    const columns = [...reader.columns];
    const warnings = reader.notices.take();
    const answered = { warnings, pageApplied: limit !== undefined };
    if (first.done) {
      const bound = reader.bounded ? { boundApplied: true as const } : {};
      return { ...answered, ...bound, results: [rowsSource(columns, first.rows, reader.rowCount)] };
    }
    isRead = true;
    ({ deadline } = ctx);
    const source = readerSource(
      columns,
      {
        async read() {
          // The first part's columns are the result's own.
          const part = first === undefined ? await reader.next() : { ...first, newColumns: [] };
          first = undefined;
          const { rows, done, newColumns } = part;
          return { rows, done, ...(newColumns.length === 0 ? {} : { newColumns }) };
        },
        async close(): Promise<SourceEnd> {
          run.end();
          const later = reader.notices.take();
          return {
            ...(reader.rowCount === undefined ? {} : { rowCount: reader.rowCount }),
            ...(later.length === 0 ? {} : { warnings: later }),
            ...(reader.bounded ? { boundApplied: true } : {}),
          };
        },
      },
      { sparseRows: true },
    );
    return { ...answered, results: [source] };
  } finally {
    if (!isRead) run.end();
  }
}
