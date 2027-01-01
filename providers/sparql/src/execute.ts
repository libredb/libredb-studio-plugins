/**
 * One run of the editor's text: held to the gate, sent once as it stands, and read as Studio asks for its rows. A page
 * is the query again with more of its rows passed over, since the package adds nothing to a text.
 */
import {
  type CallContext,
  type ExecuteAnswer,
  type ExecuteRequest,
  type PageBound,
  readerSource,
  type ResultSource,
  rowsSource,
} from "@libredb/provider-sdk/calls";
import type { Client, QueryAnswer } from "./client";
import { seconds, SparqlError, toThrown } from "./errors";
import { type Query, readQuery } from "./gate";
import { answerOfAsk, bindingsParser } from "./json-rows";
import { AnswerRows, type RowParser } from "./rows";
import type { Run, Runs } from "./runs";
import { quotedWords } from "./server-text";
import { createStop, type Stop } from "./stop";
import { triplesParser } from "./triples";

export interface RunSession {
  readonly client: Client;
  readonly runs: Runs;
  /** Whether the connection is a read-only one, on which the gate refuses more. */
  readonly readOnly: boolean;
  readonly secretForms: readonly string[];
  readonly statementTimeoutMs: number | undefined;
}

type RunAnswer = Omit<ExecuteAnswer, "executionTimeMs">;

const CANCELLED = "The query was cancelled.";
const MAY_GO_ON = "The request was closed, but the server may still be working on the query, until its own time limit.";
const GIVE_A_LIMIT = "Add timeout= to Query path to give it one.";
const PARTIAL =
  "The server ran out of its own time and answered with what it had by then: rows are missing, and a count or a sum is of a part alone.";

const LOOSE_GROUPS =
  "The query groups its rows and has no ORDER BY at its end, and a server may give them in another order for each page, so a row may be missing here or stand on two pages. Add ORDER BY with the names of the group.";

/** What the answer says of itself, for every page of it. */
function noticesOf({ isPartial, whyPartial, mostRows }: QueryAnswer): readonly string[] {
  const notices: string[] = [];
  if (isPartial) notices.push(whyPartial === undefined ? PARTIAL : `${PARTIAL} The server says: ${whyPartial}`);
  if (mostRows !== undefined) {
    const most = Number(mostRows).toLocaleString("en-US");
    notices.push(
      `The server gives at most ${most} rows to one query and this answer has as many, so there may be more. Take them in parts with ORDER BY, LIMIT and OFFSET.`,
    );
  }
  return notices;
}

/** A failure as the user is told it, by why the run was stopped and how far it had come. */
function told(error: unknown, session: RunSession, stop: Stop, run: Run): unknown {
  const wasStopped = error instanceof SparqlError && (error.kind === "cancelled" || error.kind === "timeout");
  if (stop.reason === undefined || !wasStopped) return error;
  const isOver = run.hasRows || error.facts.neverSent === true;
  const limit = session.client.statesTimeout ? MAY_GO_ON : `${MAY_GO_ON} ${GIVE_A_LIMIT}`;
  const how = isOver ? CANCELLED : limit;
  const message = stop.reason === "timeout" ? `The query took longer than its ${seconds(stop.callMs)}. ${how}` : how;
  return new SparqlError(stop.reason, message, error.facts);
}

/** The one row of an ASK. */
async function askResult(answer: QueryAnswer, page: PageBound): Promise<ResultSource> {
  const value = answerOfAsk(await answer.rest());
  const isOnPage = "unlimited" in page || (page.offset === 0 && page.limit > 0);
  return rowsSource([{ name: "answer", type: "boolean" }], isOnPage ? [[value]] : []);
}

interface RowsInput {
  readonly session: RunSession;
  readonly answer: QueryAnswer;
  readonly page: PageBound;
  readonly stop: Stop;
  readonly run: Run;
  /** Told once nothing of the run is left. */
  readonly ended: () => void;
}

/** The rows of a query as Studio pulls them. */
async function rowsResult<R>(parser: RowParser<R>, input: RowsInput): Promise<ResultSource> {
  const { session, answer, page, stop, run, ended } = input;
  const bounds = "unlimited" in page ? { offset: 0, limit: Number.POSITIVE_INFINITY } : page;
  const rows = new AnswerRows(answer, parser, {
    ...bounds,
    words: (said) => quotedWords(said, session.secretForms),
    onRow: () => run.rowsBegan(),
  });
  await rows.begin();
  return readerSource(rows.columns, {
    async read() {
      try {
        return await rows.next();
      } catch (error) {
        rows.close();
        const failure = toThrown(told(error, session, stop, run));
        ended();
        throw failure;
      }
    },
    async close() {
      rows.close();
      ended();
      const { rowCount } = rows;
      return rowCount === undefined ? {} : { rowCount };
    },
  });
}

/** Sends a query that passed the gate, and answers its rows once the first ones came. */
async function answerOf(query: Query, { page, ...rest }: Omit<RowsInput, "answer">): Promise<RunAnswer> {
  const { session, stop, ended } = rest;
  const answer = await session.client.send(query, stop);
  try {
    const input = { ...rest, page, answer };
    const isAsk = query.form === "ASK";
    const result = isAsk
      ? await askResult(answer, page)
      : await (query.form === "SELECT" ? rowsResult(bindingsParser(), input) : rowsResult(triplesParser(), input));
    if (isAsk) ended();
    const isLater = !("unlimited" in page) && page.offset > 0;
    return {
      results: [result],
      warnings: [...(isLater && query.hasLooseGroups ? [LOOSE_GROUPS] : []), ...noticesOf(answer)].map((message) => ({
        message,
      })),
      pageApplied: !("unlimited" in page),
    };
  } catch (error) {
    answer.close();
    throw error;
  }
}

export async function runStatement(
  session: RunSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<RunAnswer> {
  const query = readQuery(statement, session.readOnly);
  const stop = createStop(ctx, session.statementTimeoutMs);
  let run: Run | undefined;
  try {
    const started = session.runs.start(runId, stop);
    run = started;
    const ended = (): void => {
      stop.over();
      started.end(started.hasRows);
    };
    return await answerOf(query, { session, page, stop, run, ended });
  } catch (error) {
    stop.over();
    if (run === undefined) throw error;
    const failure = told(error, session, stop, run);
    run.end(run.hasRows || (error instanceof SparqlError && error.facts.neverSent === true));
    throw failure;
  }
}
