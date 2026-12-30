/**
 * One run of the editor's text: held to the gate, given its page, sent once over a connection of its own, and read
 * whole. The number of that connection is asked for first, since it is what a stop names.
 */
import { type CallContext, type ExecuteAnswer, type ExecuteRequest, rowsSource } from "@libredb/provider-sdk/calls";
import type { ResultSet } from "./answer";
import { asked, figureOf } from "./asked";
import type { Client, Line, Send } from "./client";
import { asSentence, ManticoreError, notManticore } from "./errors";
import { groupsKept, LAST_ROW, type Paged, withPage } from "./limit";
import { cutShort, groupsDropped, takeMeta } from "./meta";
import { onlyReads, refuseWrite } from "./read-only";
import { leavesOpen, quotedText } from "./refusals";
import type { Runs } from "./runs";
import { createStop, type Stop } from "./stop";
import { joinedTable, lower, readStatement, type Statement, wordAt } from "./text";
import { columnsOf } from "./values";

export interface RunSession {
  readonly client: Client;
  readonly runs: Runs;
  readonly readOnly: boolean;
  readonly secretForms: readonly string[];
  readonly statementTimeoutMs: number | undefined;
}

/** The time kept at the end of a call, so a statement that is out of time is still ended inside it. */
const KEPT_MS = 3_000;
/** What is kept of a call that has little time: the last quarter. */
const KEPT_SHARE = 0.25;

const NEVER_SENT = {
  cancelled: "The statement was cancelled before it was sent. Nothing was run.",
  timeout: "The statement's time ended before it was sent. Nothing was run.",
} as const;
const ENDED = {
  cancelled: "The statement was cancelled.",
  timeout: "The statement took longer than its time, so it was ended.",
} as const;
/** Where its answer did not come, nothing is known of the end of a search. */
const GOES_ON = {
  cancelled: "The statement was cancelled. The server may go on with it until it ends.",
  timeout:
    "The statement took longer than its time, so its answer is no longer waited for. The server may go on with it until it ends.",
} as const;
const OPEN =
  "The statement may have been carried out, and the server may still be at it. Look at the data before you run it again.";
const MAY_HAVE_RUN = "The statement may have been carried out. Look at the data before you run it again.";
const TOO_LATE = "The statement was carried out before the stop reached it.";
const TOO_MANY_ROWS =
  "The server answered more rows than the page asked for, so they are not shown as one. Write a LIMIT of your own.";
const ALL_IT_ASKS = `These are the first ${LAST_ROW.toLocaleString("en-US")} rows, the most this package asks for.`;

/** Every result is answered, and a reader has to know of those behind the first. */
const severalResults = (count: number): string =>
  `The server answered ${count} results, and LibreDB Studio shows the first. For what a FACET counts, run a search with GROUP BY of its own.`;

/** A column, or a member of a JSON column, and no expression. */
const PLAIN = /^[\w.\u0080-\uffff]+$/;
const LEFT_OUT =
  "A row of this answer has fewer values than columns, and the server does not say which ones it left out. Behind a LEFT JOIN write the columns of the joined table last, and without AS.";

const CONNECTION_ID = "SELECT CONNECTION_ID()";

/** How long a statement may take: its own bound, or the call's time without what a stop needs of it. */
function timeOf(ctx: CallContext, bound = Number.POSITIVE_INFINITY): number {
  const left = ctx.deadline - Date.now();
  return Math.min(bound, left - Math.min(KEPT_MS, left * KEPT_SHARE), 2 ** 31 - 1);
}

/** The number of the server's connection behind `line`, or undefined where the user may not ask, as one who only writes. */
async function connectionId(send: Send): Promise<number | undefined> {
  try {
    const { rows } = await asked(send, CONNECTION_ID, 1);
    const id = figureOf(rows[0]?.[0]);
    if (id === undefined || rows.length !== 1) throw notManticore();
    return id;
  } catch (error) {
    if (error instanceof ManticoreError && error.kind === "permission") return undefined;
    throw error;
  }
}

/** Sends what `paged` holds and answers its sets, telling `stop` how far it came. `isOpen` says so of a refusal. */
async function send(
  line: Line,
  stop: Stop,
  { paged, isOpen, timeOfRun }: { paged: Paged; isOpen: (error: ManticoreError) => boolean; timeOfRun: () => number },
): Promise<readonly ResultSet[]> {
  const id = await connectionId((sql) =>
    line.send(sql, { signal: stop.unsent, timeoutMs: timeOfRun(), most: "value" }),
  );
  stop.sending(id);
  try {
    const { sets } = await line.send(paged.sent, { signal: stop.cut, signalUntilSent: stop.unsent, most: "rows" });
    stop.came("answered");
    return sets;
  } catch (thrown) {
    const error =
      thrown instanceof ManticoreError && isOpen(thrown)
        ? new ManticoreError(thrown.kind, thrown.message, { ...thrown.facts, unsettled: true })
        : thrown;
    const facts = error instanceof ManticoreError ? error.facts : {};
    stop.came(facts.neverSent === true ? "never-sent" : facts.unsettled === true ? "lost" : "answered");
    throw error;
  }
}

/** A failure as the user is told it, by how far the statement had come and why it was stopped. */
async function told(error: unknown, stop: Stop, isRead: boolean): Promise<unknown> {
  if (!(error instanceof ManticoreError)) return error;
  const { reason } = stop;
  const { kind, message, facts } = error;
  const isLost = stop.sent && facts.unsettled === true && facts.neverSent !== true;
  if (reason === undefined) {
    return isLost && !isRead ? new ManticoreError(kind, `${asSentence(message)} ${MAY_HAVE_RUN}`, facts) : error;
  }
  if (!stop.sent || facts.neverSent === true) return new ManticoreError(reason, NEVER_SENT[reason]);
  const isOver = await stop.settled();
  if (isRead) {
    return isOver
      ? new ManticoreError(reason, ENDED[reason])
      : new ManticoreError(reason, GOES_ON[reason], { unsettled: true });
  }
  // The server's own sentence says what became of a write.
  return isLost ? new ManticoreError("connection", OPEN) : error;
}

/**
 * Refuses rows whose values may stand under a column that is not theirs. The cells a LEFT JOIN leaves out are all those
 * of the joined table, so where the last columns are its own and as many as are left out, they are the ones. Only a plain
 * column counts as its own: the server writes the value of `b.x + n` in such a row, under the name of another column.
 */
function checkLeftOut({ columns = [], leftOut }: ResultSet, joined: string | undefined): void {
  if (leftOut === 0) return;
  const last = columns.slice(-leftOut);
  const isOwn = ({ name }: { readonly name: string }): boolean =>
    joined !== undefined && lower(name).startsWith(`${joined}.`) && PLAIN.test(name.slice(joined.length + 1));
  if (!last.every(isOwn)) {
    throw new ManticoreError("query", LEFT_OUT);
  }
}

type Answered = Omit<ExecuteAnswer, "executionTimeMs">;

/** What was asked, beside the answer to it. */
interface Asked {
  readonly statement: Statement;
  readonly paged: Paged;
  readonly isAll: boolean;
}

/** The answer Studio gets of `sets`, whose rows are the page where `paged` says so. */
function answerOf(
  sets: readonly ResultSet[],
  { statement, paged, isAll }: Asked,
  secretForms: readonly string[],
): Answered {
  const found = takeMeta(sets, paged.asksMeta);
  const [first, ...others] = found.sets;
  if (first === undefined || (paged.window !== undefined && first.columns === undefined)) throw notManticore();
  let { rows } = first;
  if (paged.applied && paged.window !== undefined && rows.length > paged.window.limit) {
    throw new ManticoreError("query", TOO_MANY_ROWS);
  }
  const isCut = paged.applied && isAll && rows.length > LAST_ROW;
  if (isCut) rows = rows.slice(0, LAST_ROW);
  // A page that is full, or not the first, says nothing about how many rows there are.
  const isPart = paged.applied && !isAll && ((paged.window?.offset ?? 0) > 0 || rows.length === paged.window?.limit);
  const count = first.columns === undefined ? first.total : isPart || isCut ? undefined : rows.length;
  const said = [...found.sets.map(({ warning }) => warning), found.meta?.get("warning") ?? ""];
  const warnings = new Set(said.filter((text) => text !== "").map((text) => quotedText(text, secretForms)));
  const short = groupsDropped(found, groupsKept(statement, paged)) ?? cutShort(found, paged);
  if (short !== undefined) warnings.add(short);
  if (isCut) warnings.add(ALL_IT_ASKS);
  if (others.length > 0) warnings.add(severalResults(found.sets.length));
  return {
    results: [
      rowsSource(columnsOf(first.columns ?? []), rows, count),
      ...others.map((set) => rowsSource(columnsOf(set.columns ?? []), set.rows, set.rows.length)),
    ],
    warnings: [...warnings].map((message) => ({ message })),
    pageApplied: paged.applied && !isAll,
    ...(isCut ? { boundApplied: true as const } : {}),
  };
}

export async function runStatement(
  session: RunSession,
  { statement: text, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<Answered> {
  const statement = readStatement(text);
  refuseWrite({ readOnly: session.readOnly, statement });
  const paged = withPage(statement, page);
  const isRead = onlyReads(statement);
  const stop = createStop(session.client, { isRead, deadline: ctx.deadline });
  const letGo = session.runs.start(runId, stop);
  const line = session.client.line();
  const ends = performance.now() + timeOf(ctx, session.statementTimeoutMs);
  const timer = setTimeout(() => void stop.stop("timeout"), Math.max(0, ends - performance.now()));
  const cancel = (): void => void stop.stop(Date.now() >= ctx.deadline ? "timeout" : "cancelled");
  ctx.signal.addEventListener("abort", cancel, { once: true });
  if (ctx.signal.aborted) cancel();
  let isStopped = false;
  try {
    const isOpen = ({ message }: ManticoreError): boolean => !isRead && leavesOpen(statement.pieces, message);
    const sets = await send(line, stop, { paged, isOpen, timeOfRun: () => ends - performance.now() });
    if (stop.reason !== undefined && isRead) {
      // What a search that was ended answers is a part of its rows, and nothing in it says so.
      throw new ManticoreError("cancelled", ENDED.cancelled);
    }
    if (wordAt(statement.pieces, 0) === "SELECT")
      for (const set of sets) checkLeftOut(set, joinedTable(statement.pieces));
    const answer = answerOf(sets, { statement, paged, isAll: "unlimited" in page }, session.secretForms);
    if (stop.reason === undefined) return answer;
    return { ...answer, warnings: [{ message: TOO_LATE }, ...answer.warnings] };
  } catch (error) {
    const failure = await told(error, stop, isRead);
    isStopped = failure instanceof ManticoreError && failure.kind === stop.reason && failure.facts.unsettled !== true;
    throw failure;
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", cancel);
    line.close();
    letGo();
    stop.over(isStopped);
  }
}
