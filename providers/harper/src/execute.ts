/**
 * One run of one statement: read, held to the gate, sent once and answered whole, since Harper has no cursor. The page
 * is cut out of the answer here (pages.ts says why).
 *
 * Harper has no way to stop a statement. What is told of a write is what is known of it: one that was sent and has no
 * answer may have been carried out, and one that was answered behind the stop of its run was.
 */
import {
  type CallContext,
  type ExecuteAnswer,
  type ExecuteRequest,
  type ResultSource,
  rowsSource,
} from "@libredb/provider-sdk/calls";
import { memberAt, textOf } from "./answer";
import type { Client, HarperRequest, Send } from "./client";
import { backwardsByKey } from "./conditions";
import { BY_AN_INDEX, HarperError, notHarper, refusedBeforeSend, toldOfWrite } from "./errors";
import { type Kind, type Path, type Plain, type Table, type Verdict, verdictOf } from "./gate";
import { describedTable } from "./objects";
import { type Page, pagedStatement, wantsKey } from "./pages";
import { type ReadRole, readRole, refuseWrite } from "./read-only";
import { SAYS_NO_MORE } from "./refusals";
import { rowsIn, type Shown, shownRows } from "./rows";
import type { Runs } from "./runs";
import { shownSentence } from "./shown";
import { createStop, type StopReason } from "./stop";
import { isName, type Reading, readText, withoutLoneIn } from "./texts";
import { hasKeyOfOneKind, refuseUnfit, type Write } from "./writes";

export interface RunSession {
  readonly client: Client;
  readonly runs: Runs;
  readonly readOnly: boolean;
  /** Whether a statement of this connection is run as a role that may only read. */
  readonly lowers: boolean;
  /** Whether the server is one that fewer forms are sent to (conditions.ts). */
  readonly isBefore54: boolean;
  readonly statementTimeoutMs: number | undefined;
}

/** How long the answer to a write is waited for once its run was stopped, and what the call needs behind that. */
const GRACE_MS = 5_000;
const ANSWER_MS = 250;
/** What is kept of a call that has little time: the last quarter. */
const KEPT_SHARE = 0.25;

const GOES_ON = "Harper cannot stop a statement, so the server may still work on it.";
const CARRIES_OUT = "but it had been sent, and Harper carries out what it has begun. Look before you run it again.";
const NOT_SENT: Readonly<Record<StopReason, string>> = {
  cancelled: "The statement was cancelled before it was sent. Nothing was run.",
  timeout: "The statement's time ended before it was sent. Nothing was run.",
};
const ENDED: Readonly<Record<StopReason, string>> = {
  cancelled: `The statement was cancelled. ${GOES_ON}`,
  timeout: `The statement took longer than its time, so its answer is not waited for. ${GOES_ON}`,
};
const OPEN: Readonly<Record<StopReason, string>> = {
  cancelled: `The statement was cancelled, ${CARRIES_OUT}`,
  timeout: `The statement took longer than its time, ${CARRIES_OUT}`,
};
const CARRIED_OUT: Readonly<Record<StopReason, string>> = {
  cancelled: "The statement had been sent when it was cancelled, and Harper carried it out.",
  timeout: "The statement took longer than its time, and Harper carried it out.",
};
const OFFSET_PAST_END =
  "Harper answers an OFFSET behind the last row with rows that are not of the result. Leave it out and use the pages.";
const KEY_UNREAD =
  "Harper does not say which column is the key of this table. If it is the one of the ORDER BY, the row of a bound may be missing here or be one too many: write the column twice, as in ORDER BY id DESC, id DESC.";
const LOST_GROUPS =
  "Harper can lose this order, since the WHERE names the key or a column with an index. Write the aggregate itself, as in ORDER BY COUNT(*) DESC.";
const INDEX_UNREAD =
  "Harper does not say which columns have an index. If the WHERE names one, or the key, the rows may stand in another order: write the aggregate itself behind ORDER BY.";
const LEFT_OUT =
  "Harper can leave rows out of a write without a WHERE, and out of COUNT(*) too. Compare the number of changed rows with what SELECT * FROM table ORDER BY key answers.";
const PAGES_TOO_LARGE =
  "The rows up to this page are larger than one request may take. Narrow the statement with WHERE.";
const WHOLE_TOO_LARGE =
  "Harper answers this statement right without a LIMIT alone, and all of its rows are larger than one request may take. Narrow it with WHERE, or where it has no DISTINCT write the number of the column too, as in ORDER BY name, 1.";

const BY_ITS_NAME =
  "It is the answer to an ORDER BY of an aggregate too, where no WHERE goes by an index. Give the aggregate a name and order by that, as in COUNT(*) AS n and ORDER BY n.";
const EXTREME_LOST = `Harper can leave a MIN or a MAX of a text, or of true and false, without a value where it goes by no index to the rows. ${BY_AN_INDEX} Ask for a COUNT(DISTINCT ...) in a SELECT of its own.`;
const GROUPS_LOST = `Harper can leave out groups here, since the HAVING compares a MIN or a MAX of a text, or of true and false, which has no value where Harper goes by no index to the rows. ${BY_AN_INDEX}`;
const ZERO_PASSED = `Harper can pass over a 0 behind a null where it works out a MIN or a MAX and goes by no index to the rows: the value is another one or null then, and a HAVING can leave out the group. ${BY_AN_INDEX}`;
const NULL_TWICE =
  "Harper can answer null twice here: once for the rows of the join without a partner, and once for those whose value is null. A HAVING and a LIMIT take them for two groups. Write GROUP BY COALESCE(city, '-') with the same expression in the list, which makes one of them.";
const BESIDE_ALL =
  "Harper can order by a column of the table where it has the name that this SELECT gives with AS and orders by. If it has one, give the other a name of its own.";
const COLUMN_LOST =
  "The answer has fewer columns than the SELECT names. Harper makes one of two columns with the same name, and can do so with two expressions without a name. An order by one of them can be lost with it. Give each one its own with AS.";

/** How many names a sentence repeats. */
const MAX_NAMED = 5;
const noneHolds = (names: readonly string[]): string => {
  const more = names.length - MAX_NAMED;
  const named = `${names.slice(0, MAX_NAMED).join(", ").slice(0, 200)}${more > 0 ? ` and ${more} more` : ""}`;
  return shownSentence(
    `No row here holds ${named}. Harper compares names by case, and leaves out an attribute that a row does not have.`,
  );
};

/** What is said of the parts of a SELECT whose answers were not compared with another database. */
const notCompared = (named: readonly string[]): string => {
  const [last, ...more] = named.toReversed();
  const all = more.length === 0 ? last : `${more.toReversed().join(", ")} and ${last}`;
  return `The answer of ${all} was not compared with another database. Check it against rows you know.`;
};

/** What is said of a name that Harper gives to a column of the list, and not to the one that a * of a join has. */
const namedFirst = (name: string): string =>
  shownSentence(
    `Here ${name.slice(0, 80)} is the column that the SELECT names, and ${name.slice(0, 80)}1 is the one of the * with the same name. Give the first a name of its own with AS.`,
  );

/** The member of a write's answer that lists the keys of the rows it changed. */
const CHANGED: Readonly<Record<Exclude<Kind, "select">, string>> = {
  insert: "inserted_hashes",
  update: "update_hashes",
  delete: "deleted_hashes",
};

/** How long a statement may take: its own bound, or the call's time without what is kept behind it. */
export function timeOf(
  { deadline }: Pick<CallContext, "deadline">,
  writes: boolean,
  bound = Number.POSITIVE_INFINITY,
): number {
  const left = deadline - Date.now();
  const kept = writes ? GRACE_MS + ANSWER_MS : ANSWER_MS;
  return Math.min(bound, left - Math.min(kept, left * KEPT_SHARE), 2 ** 31 - 1);
}

/** A failure as the user is told it, where a stop was what ended the run. */
function told(error: unknown, reason: StopReason | undefined, writes: boolean): unknown {
  if (!(error instanceof HarperError) || error.fate === undefined) return error;
  const stopped = reason ?? (error.kind === "timeout" ? "timeout" : undefined);
  if (stopped === undefined || !/^(?:cancelled|timeout)$/.test(error.kind)) return error;
  if (error.fate === "not-sent") return reason === undefined ? error : new HarperError(stopped, NOT_SENT[stopped]);
  return new HarperError(stopped, (writes ? OPEN : ENDED)[stopped]);
}

const wasStopped = (error: unknown): boolean =>
  error instanceof HarperError && (error.kind === "cancelled" || error.kind === "timeout");

/** What the server says of the table, or undefined where it refuses to. */
async function saidOf(send: Send, { database, table }: Table): Promise<unknown> {
  try {
    return await send({ ask: "describeTable", database, table });
  } catch (error) {
    // What the server said of the table is no answer to the statement, which has one of its own.
    if (error instanceof HarperError && error.fate === undefined) return undefined;
    throw error;
  }
}

/** The name of a column as the server describes it, and whether it has an index. */
const nameOf = (column: unknown): string => textOf(memberAt(column, "attribute")) ?? "";
const hasIndex = (column: unknown): boolean =>
  memberAt(column, "indexed") === true || memberAt(column, "is_primary_key") === true;

/** The key of the table of a plain SELECT, or undefined where the server refuses to say it. */
const keyOf = async (send: Send, plain: Plain | undefined): Promise<string | undefined> =>
  wantsKey(plain) ? textOf(memberAt(await saidOf(send, plain), "primary_key")) : undefined;

/**
 * What stays open of the order of a SELECT, where the server does not describe its tables.
 *
 * @throws The refusal of one that Harper would answer in another order, or without the row of a bound.
 */
async function openOf(send: Send, { backwards, grouped, tables }: Verdict): Promise<readonly string[]> {
  if (backwards === undefined && grouped === undefined) return [];
  const said = await Promise.all(tables.map((table) => saidOf(send, table)));
  if (backwards !== undefined) {
    const key = textOf(memberAt(said[0], "primary_key"));
    if (key === backwards.column) throw backwardsByKey(backwards);
    return key === undefined ? [KEY_UNREAD] : [];
  }
  const columns = said.map((table) => memberAt(table, "attributes"));
  const isIndexed = (column: unknown): boolean =>
    grouped?.some((token) => isName(token) && token.value === memberAt(column, "attribute")) === true &&
    hasIndex(column);
  if (columns.some((each) => Array.isArray(each) && each.some(isIndexed))) throw refusedBeforeSend(LOST_GROUPS);
  return columns.every(Array.isArray) ? [] : [INDEX_UNREAD];
}

/** Whether a value is missing where the SELECT asks for a MIN or a MAX. */
const lacksExtreme = ({ columns = 0, extremes }: Verdict, shown: ReturnType<typeof shownRows>): boolean =>
  extremes === true && (shown.columns.length < columns || shown.hasEmptyColumn);

/** Whether null can stand twice in the result: one is on the page, may be in front of it, or can be left out. */
const mayHoldNullTwice = ({ splitsNull, cutsNull, skips, whole }: Verdict, offset: number, hasNull: boolean): boolean =>
  splitsNull === true && (hasNull || cutsNull === true || offset > 0 || skips === true || (whole?.from ?? 0) > 0);

/** Whether Harper goes by an index to the rows of a join: to those of each joined table by its ON, or to all by the WHERE. */
async function goesByIndex(send: Send, tables: readonly Table[], paths: readonly Path[]): Promise<boolean> {
  const said = await Promise.all(tables.map((table) => saidOf(send, table)));
  const isIndexed = (at: number, names: readonly string[]): boolean => {
    const columns = memberAt(said[at], "attributes");
    return Array.isArray(columns) && columns.some((each) => hasIndex(each) && names.includes(nameOf(each)));
  };
  const isBound = paths.every(({ where, isLeft }, at) => !isLeft && isIndexed(at, where));
  return isBound || paths.every(({ on, where }, at) => isIndexed(at, at === 0 ? where : on));
}

/** Whether a MIN or a MAX can pass over a 0: it goes over every row, and not by the key, which holds no null. */
async function mayPassZero(send: Send, { passesZero, extremeOf, paths, tables }: Verdict): Promise<boolean> {
  if (passesZero !== true) return false;
  if (paths !== undefined) return !(await goesByIndex(send, tables, paths));
  if (extremeOf === undefined) return true;
  return textOf(memberAt(await saidOf(send, tables[0] as Table), "primary_key")) !== extremeOf;
}

/** The rows of the page, asked for with those in front of it. */
async function readPage(
  send: Send,
  { reading, verdict, page, role }: Prepared & { readonly page: Page },
): Promise<Shown> {
  const open = await openOf(send, verdict);
  const passesZero = await mayPassZero(send, verdict);
  const statement = pagedStatement(reading, verdict, page, await keyOf(send, verdict.plain));
  const { offset, limit } = page;
  const request: HarperRequest =
    role === undefined ? { ask: "sql", statement, writes: false } : { ask: "sqlLowered", statement, role };
  try {
    const all = rowsIn(await send(request)).slice(verdict.whole?.from, verdict.whole?.to);
    const rows = all.slice(offset, limit === undefined ? undefined : offset + limit);
    const shown = shownRows(rows);
    const held = new Set(shown.columns.map(({ name }) => name));
    const absent = held.size === 0 ? [] : (verdict.names ?? []).filter((name) => !held.has(name));
    const isStarOfJoin = verdict.columns === undefined && verdict.tables.length > 1;
    const names = isStarOfJoin ? (verdict.names ?? []) : [];
    const named = names.find((name) => held.has(name) && held.has(`${name}1`) && !names.includes(`${name}1`));
    const notices = [
      ...open,
      ...(named === undefined ? [] : [namedFirst(named)]),
      ...(verdict.skips === true ? [OFFSET_PAST_END] : []),
      ...(absent.length === 0 ? [] : [noneHolds(absent)]),
      ...(rows.length > 0 && lacksExtreme(verdict, shown) ? [EXTREME_LOST] : []),
      ...(verdict.losesGroups === true ? [GROUPS_LOST] : []),
      ...(passesZero ? [ZERO_PASSED] : []),
      ...(mayHoldNullTwice(verdict, offset, shown.hasNull) ? [NULL_TWICE] : []),
      ...(verdict.besideAll === true ? [BESIDE_ALL] : []),
      ...(held.size > 0 && held.size + absent.length < (verdict.columns ?? 0) ? [COLUMN_LOST] : []),
      ...(verdict.uncompared === undefined ? [] : [notCompared(verdict.uncompared)]),
      ...shown.notices,
    ];
    return { columns: shown.columns, source: shown.source, notices };
  } catch (error) {
    if (verdict.byCall === true && error instanceof HarperError && error.message.includes(SAYS_NO_MORE)) {
      throw new HarperError(error.kind, `${error.message} ${BY_ITS_NAME}`, error.fate);
    }
    // A failure of the request, and not of the page that was cut out of its answer.
    const isTooLarge = error instanceof HarperError && error.kind === "byte-budget-refusal" && error.fate !== undefined;
    if (!isTooLarge || (offset === 0 && verdict.whole === undefined)) throw error;
    throw new HarperError(error.kind, verdict.whole === undefined ? PAGES_TOO_LARGE : WHOLE_TOO_LARGE, error.fate);
  }
}

/**
 * Holds a write to the columns of its table and their types, which are asked for first. A failure of that request
 * leaves nothing open: the write was never sent. A DELETE of every row has no column to hold, so it is sent where the
 * server refuses to describe the table.
 *
 * @returns Whether Harper may leave a row out of it: of two whose keys are 5 and '5' a write of every row takes one.
 */
async function checkWrite(send: Send, write: Write | undefined): Promise<boolean> {
  if (write === undefined) return false;
  const { database = "", table, conditions, sets } = write;
  const isWhole = conditions.length === 0;
  try {
    if (isWhole && sets.length === 0) return !hasKeyOfOneKind(await saidOf(send, write));
    const described = await describedTable(send, [database, table]);
    refuseUnfit(write, described);
    return isWhole && !hasKeyOfOneKind(described);
  } catch (error) {
    if (!(error instanceof HarperError) || error.fate === undefined) throw error;
    throw toldOfWrite(new HarperError(error.kind, error.message, "not-sent"));
  }
}

interface Written {
  readonly changed: number;
  readonly notices: readonly string[];
}

/** What a write says of itself: the keys of the rows it changed, and of those it left out. */
function writtenIn(body: unknown, kind: Exclude<Kind, "select">): Written {
  const [changed, skipped] = [memberAt(body, CHANGED[kind]), memberAt(body, "skipped_hashes")];
  if (!Array.isArray(changed)) throw toldOfWrite(notHarper());
  const left = Array.isArray(skipped) ? skipped.length : 0;
  const were = left === 1 ? "1 row was" : `${left.toLocaleString("en-US")} rows were`;
  const why =
    kind === "insert" ? `left out: a row with ${left === 1 ? "its" : "their"} key exists` : "left out by the server";
  return { changed: changed.length, notices: left === 0 ? [] : [`${were} ${why}.`] };
}

interface Prepared {
  readonly reading: Reading;
  readonly verdict: Verdict;
  /** The role the statement is run as, where the connection lowers its rights. */
  readonly role: ReadRole | undefined;
}

/** @throws The refusal of a text that is not sent on this connection. */
function prepared({ readOnly, lowers, isBefore54 }: RunSession, text: string): Prepared {
  const reading = withoutLoneIn(readText(text));
  const verdict = verdictOf(reading, isBefore54);
  refuseWrite({ readOnly, verdict });
  return { reading, verdict, role: lowers ? readRole(verdict.tables) : undefined };
}

type Answered = Omit<ExecuteAnswer, "executionTimeMs">;

const answered = (source: ResultSource, notices: readonly string[], pageApplied: boolean): Answered => ({
  results: [source],
  warnings: notices.map((message) => ({ message })),
  pageApplied,
});

/** Runs the one statement of the request. */
export async function runStatement(
  session: RunSession,
  { statement: text, runId, page }: ExecuteRequest,
  ctx: CallContext,
): Promise<Answered> {
  const { client, runs, statementTimeoutMs } = session;
  const plan = prepared(session, text);
  const { kind } = plan.verdict;
  const writes = kind !== "select";
  const stop = createStop();
  const letGo = runs.start(runId, stop);
  const ends = performance.now() + timeOf(ctx, writes, statementTimeoutMs);
  const send: Send = (request) =>
    client.send(request, {
      signal: stop.signal,
      timeoutMs: ends - performance.now(),
      graceMs: () => Math.min(GRACE_MS, ctx.deadline - Date.now() - ANSWER_MS),
    });
  const cancel = (): void => void stop.stop(Date.now() >= ctx.deadline ? "timeout" : "cancelled");
  ctx.signal.addEventListener("abort", cancel, { once: true });
  if (ctx.signal.aborted) cancel();
  let failure: unknown;
  try {
    if (!writes) {
      const asked = "unlimited" in page ? { offset: 0, limit: undefined } : page;
      const { source, notices } = await readPage(send, { ...plan, page: asked });
      return answered(source, notices, true);
    }
    const mayLeaveOut = await checkWrite(send, plan.verdict.write);
    const written = writtenIn(await send({ ask: "sql", statement: plan.reading.statement, writes }), kind);
    const stopped = stop.reason ?? (performance.now() >= ends ? "timeout" : undefined);
    const isEmptyWhole = plan.verdict.write?.conditions.length === 0 && written.changed === 0;
    const notices = [
      ...(stopped === undefined ? [] : [CARRIED_OUT[stopped]]),
      ...written.notices,
      ...(mayLeaveOut || isEmptyWhole ? [LEFT_OUT] : []),
    ];
    return answered(rowsSource([], [], written.changed), notices, false);
  } catch (error) {
    failure = told(error, stop.reason, writes);
    throw failure;
  } finally {
    ctx.signal.removeEventListener("abort", cancel);
    letGo();
    stop.over(wasStopped(failure));
  }
}
