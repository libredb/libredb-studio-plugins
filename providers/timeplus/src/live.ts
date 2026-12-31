/**
 * A read that may never end. A read of a stream answers what is stored and ends. One that asks for new rows does not,
 * and neither does one of a view that does so in its own definition, or of a view on such a view.
 *
 * So the rows of a read are gathered for a moment, in which every ordinary one ends. One that has not is asked about on
 * the server. A read that waits for new rows then has ten seconds from its start, after which the server ends it and
 * what came is the answer. Every other read goes on for as long as it may take.
 *
 * The server is asked two things, since neither tells it all. What it counts of the running read says whether the
 * statement itself asks for new rows, which the plan of one over a window does not show on every version. The plan of
 * the same text says whether a view in it does, which is not counted.
 */
import { ask, figureOf, type JsonObject } from "./answer";
import type { Send } from "./client";
import { isRefusal, TimeplusError } from "./errors";
import { asText } from "./names";
import type { AnswerRows, Gathered } from "./rows";
import { asksForNewRows, type Statement, tokensOf } from "./statement";

/**
 * After how long the server is asked about a read. It answers for the views as they are then, so the less time passes
 * since the read began, the less likely it is that somebody has replaced one of them.
 */
const ASK_MS = 250;
/** How long the question may take. A subquery of the text that waits for new rows makes the question wait as well. */
export const ASKING_MS = 2_500;
/** How long a read of new rows gathers them. */
export const WINDOW_MS = 10_000;
/** What is left of a run's time to end such a read in. */
const KEPT_MS = 1_000;
/** How many views deep the definition is looked into. */
const MAX_VIEWS = 8;

/** What reads a stream as it grows; an error names it as well. */
const WAITS = /^\s*StreamingStoreSource\b/m;
/** What reads what is outside the server's own storage, both what is there and what is still to come. */
const MAY_WAIT = /^\s*\(?(?:LogStream|KafkaSource|PulsarSource|NATSJetstreamSource|Random|Remote|ReadFromRemote)\b/m;

const linesOf = (rows: readonly JsonObject[]): string => rows.map((row) => String(Object.values(row)[0])).join("\n");

/** Whether the text, or a view it reads, asks for new rows. The server writes a view out one level at a time. */
async function definitionAsks(send: Send, { text, tokens }: Statement): Promise<boolean> {
  if (asksForNewRows(tokens)) return true;
  let known = text;
  for (let depth = 0; depth < MAX_VIEWS; depth += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each question is about the answer before it.
    const written = linesOf(await ask(send, `EXPLAIN SYNTAX ${known}`));
    if (asksForNewRows([...tokensOf(written)])) return true;
    if (written === known) return false;
    known = written;
  }
  return false;
}

/** Whether the server counts the running read as one of new rows, or undefined where it does not say. */
async function countsAsLive(send: Send, queryId: string): Promise<boolean | undefined> {
  const counted = `SELECT ProfileEvents['StreamingSelectQuery'] AS live FROM system.processes WHERE query_id = ${asText(queryId)}`;
  try {
    const [row] = await ask(send, counted);
    return row === undefined ? undefined : figureOf(row.live) !== 0;
  } catch (error) {
    if (error instanceof TimeplusError) return undefined;
    throw error;
  }
}

/** Whether the read waits for new rows, as far as the server can tell. */
async function waitsForNewRows(send: Send, queryId: string, statement: Statement): Promise<boolean> {
  if ((await countsAsLive(send, queryId)) === true) return true;
  try {
    const plan = linesOf(await ask(send, `EXPLAIN PIPELINE ${statement.text}`));
    return WAITS.test(plan) || (MAY_WAIT.test(plan) && (await definitionAsks(send, statement)));
  } catch (error) {
    if (!(error instanceof TimeplusError)) throw error;
    if (error.facts.waited === true) return true;
    // Without an answer, what the text itself says is what is known.
    return !isRefusal(error) && asksForNewRows(statement.tokens);
  }
}

export interface ReadInput {
  readonly rows: AnswerRows;
  readonly statement: Statement;
  /** The name of the read on the server. */
  readonly queryId: string;
  /** How to ask the server, or undefined where it runs no read of new rows for this user. */
  readonly send: Send | undefined;
  /** When the statement was sent and when its time ends, on the clock of `performance.now()`. */
  readonly began: number;
  readonly ends: number;
}

/** How far a read came: to its end, or to rows that are all there, or to the first rows of one that goes on. */
export type FirstRows =
  | { readonly live: false; readonly ended: boolean }
  | { readonly live: true; readonly came: Gathered; readonly failure?: unknown };

export async function readFirst({ rows, statement, queryId, send, began, ends }: ReadInput): Promise<FirstRows> {
  const window = Math.max(0, Math.min(WINDOW_MS, ends - began - KEPT_MS));
  if ((await rows.gather(began + Math.min(ASK_MS, window / 2))) === "ended") return { live: false, ended: true };
  if (send === undefined || !(await waitsForNewRows(send, queryId, statement)))
    return { live: false, ended: rows.ended };
  try {
    return { live: true, came: await rows.gather(began + window) };
  } catch (failure) {
    // The rows that came before it are there all the same.
    return { live: true, came: "ended", failure };
  }
}

const COUNT = (count: number): string => `${count.toLocaleString("en-US")} row${count === 1 ? "" : "s"}`;

/** What is said of a read of new rows, by how it was ended after `seconds`. */
export function liveNotice(
  { count, came, stopped }: { readonly count: number; readonly came: Gathered; readonly stopped: boolean },
  seconds: number,
): string {
  const time = seconds === 1 ? "second" : `${seconds} seconds`;
  const end = stopped
    ? "The server has stopped it."
    : "The server did not confirm the stop, so it may still run there. Look for it under Sessions.";
  if (came !== "time") {
    return `This read waits for new rows and never ends. It stopped at ${COUNT(count)}.${stopped ? "" : ` ${end}`}`;
  }
  if (count === 0) {
    return `This read waits for new rows, and none came in ${seconds === 1 ? "1 second" : time}. ${end} For what is stored, leave out query_mode, or read the stream and not this view.`;
  }
  return `This read waits for new rows and never ends. ${count === 1 ? "This is" : "These are"} the ${COUNT(count)} of the first ${time}. ${end} Run it again for later ones.`;
}
