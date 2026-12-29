/**
 * One run of the editor's text: its USE taken out, held to the gate, sent once, and read as Studio asks for its rows.
 *
 * The page is made here, since a text may hold a LIMIT and a START of its own: the rows before the page are passed over
 * and the page's follow. A text the gate found to be one read is answered while its rows come, and its call is ended
 * when the page is full. Every other text is read to its end before anything is answered, whatever the page holds:
 * ending its call would undo what it has not finished, and an error at its end takes back the rows before it.
 */
import {
  type CallContext,
  type ExecuteAnswer,
  type ExecuteRequest,
  type PageBound,
  readerSource,
  type ResultSource,
  rowsSource,
  type RowBatch,
} from "@libredb/provider-sdk/calls";
import { createEnding, type Ending } from "./ending";
import { brokenOff, refusedBeforeSend, SurrealdbError, toThrown } from "./errors";
import type { Frame } from "./frames";
import { refusalOf, refusedAsWrite, Tokens } from "./gate";
import type { Answer, Client } from "./grpc-client";
import { lex } from "./lex";
import type { Scope } from "./names";
import { positionOf } from "./position";
import { asSentence } from "./refusals";
import { HeldRows, Room, RowMaker, type Rows } from "./results";
import type { Runs } from "./runs";
import { placeText } from "./use";
import type { WireValue } from "./wire-value";

export interface RunSession {
  readonly client: Client;
  readonly runs: Runs;
  readonly readOnly: boolean;
  /** Whether the server knows a transaction that only reads. */
  readonly readOnlyBlock: boolean;
  /** Where a text runs that names no place. */
  readonly scope: Scope;
  readonly heldTo: Scope;
  readonly token: boolean;
  readonly statementTimeoutMs: number | undefined;
}

const MIB = 1_048_576;
const MAX_TEXT_MIB = 1;
const MAX_HELD_MIB = 16;
const MAX_RESULTS = 200;
/** The time kept at the end of a call, so the failure of one that is out of time is told inside it. */
const KEPT_MS = 500;
const KEPT_SHARE = 0.1;

const NO_STATEMENT = "The editor holds no statement. Nothing was sent.";
const TEXT_TOO_LARGE = `The text is larger than ${MAX_TEXT_MIB} MiB, the most one run takes. Nothing was sent.`;
const HALF_CHARACTER = "The text holds half of a character, which cannot be sent as it is. Nothing was sent.";
const ANSWERED_NONE = "The statement answered NONE.";
const STOPPED_WRITE =
  "The server ends a statement whose call is ended. A statement that had finished by then keeps what it wrote: look at the data before you run the text again.";
const MAY_HAVE_RUN = "The statement may have been carried out. Look at the data before you run it again.";
const OTHERS_RAN = "The other statements ran.";

const BLOCK_START = "BEGIN READ ONLY;\n";
/** The end stands on a line of its own, since a comment may end the text. */
const BLOCK_END = "\n;COMMIT";
/** The lines the block puts in front of the text. */
const BLOCK_LINES = 1;

const TRANSACTION = new Set(["BEGIN", "COMMIT", "CANCEL"]);

/** One text on its way. */
interface Run {
  readonly text: string;
  readonly scope: Scope;
  /** Whether the gate found every statement of it to be a read. */
  readonly reads: boolean;
  /** Whether the server's read-only transaction stands around it. */
  readonly inBlock: boolean;
  /** Whether its statements share a transaction, so that one that fails takes the others with it. */
  readonly together: boolean;
}

const words = (count: number): string => count.toLocaleString("en-US");

function sharesTransaction(tokens: Tokens): boolean {
  return tokens.list.some(
    (_, at) => TRANSACTION.has(tokens.word(at) ?? "") && !tokens.isMember(at) && !tokens.isKey(at),
  );
}

function prepare(session: RunSession, typed: string): Run {
  if (typed.trim() === "") throw refusedBeforeSend(NO_STATEMENT);
  if (Buffer.byteLength(typed, "utf8") > MAX_TEXT_MIB * MIB) throw refusedBeforeSend(TEXT_TOO_LARGE);
  if (!typed.isWellFormed()) throw refusedBeforeSend(HALF_CHARACTER);
  const { scope: from, heldTo, token, readOnly, readOnlyBlock } = session;
  const { text, lexed, scope } = placeText(typed, lex(typed), { from, heldTo, token });
  const tokens = new Tokens(text, lexed.tokens);
  if (lexed.unclear === undefined && lexed.tokens.every((_, at) => tokens.isOp(at, ";"))) {
    throw refusedBeforeSend(NO_STATEMENT);
  }
  const refusal = refusalOf(text, lexed);
  if (readOnly && refusal !== undefined) throw refusedAsWrite(refusal);
  const inBlock = readOnly && readOnlyBlock;
  return { text, scope, reads: refusal === undefined, inBlock, together: inBlock || sharesTransaction(tokens) };
}

type Part = Extract<Frame, { kind: "rows" }>;

/** The frames of the user's own statements, counted from 0, without the two of the block around them. */
class Statements {
  /** How many statements the user's text has. */
  count = 0;
  /** The failure that is told and the place of its statement; those of the block around them stand behind all others. */
  private failed: readonly [number, SurrealdbError] | undefined;
  private failures = 0;
  private peeked: Part | undefined;
  private ended = false;

  constructor(
    private readonly answer: Answer,
    private readonly run: Run,
  ) {}

  async begin(): Promise<void> {
    const frame = await this.answer.next();
    if (frame.kind !== "begin") throw brokenOff();
    this.count = frame.statements - (this.run.inBlock ? 2 : 0);
    // Each statement takes a character at least, and the server's number bounds what is kept for each.
    if (this.count > this.run.text.length) throw brokenOff();
  }

  /** Whether the first part of the answer is a list, whose rows can be answered while they come. */
  async beginsList(): Promise<boolean> {
    this.peeked = await this.next();
    return this.peeked?.single === false;
  }

  /** The next part of a statement's answer, or nothing at the end of all. */
  async next(): Promise<Part | undefined> {
    const { peeked } = this;
    if (peeked !== undefined) {
      this.peeked = undefined;
      return peeked;
    }
    while (!this.ended) {
      // oxlint-disable-next-line no-await-in-loop -- one reader takes the answer's frames in their order.
      const frame = await this.answer.next();
      this.ended = frame.kind === "end";
      if (frame.kind === "end") break;
      if (frame.kind === "begin") throw brokenOff();
      const index = frame.index - (this.run.inBlock ? 1 : 0);
      const own = index >= 0 && index < this.count;
      if (frame.kind === "failed") this.fails(own ? index : this.count, frame.error);
      else if (own) return { ...frame, index };
    }
    return undefined;
  }

  /** Keeps the first failure; one that says only that another statement failed gives way to that one. */
  private fails(index: number, error: SurrealdbError): void {
    this.failures += 1;
    const [first, kept] = this.failed ?? [];
    const follows = error.facts.follows === true;
    const keptFollows = kept?.facts.follows === true;
    if (first === undefined || (follows === keptFollows ? index <= first : keptFollows)) this.failed = [index, error];
  }

  /** The error the run is told by. */
  failure(together: boolean): SurrealdbError | undefined {
    const [index, error] = this.failed ?? [];
    if (index === undefined || error === undefined || index === this.count || this.count === 1) return error;
    const others = !together && this.failures === 1 ? ` ${OTHERS_RAN}` : "";
    const sentence = `Statement ${index + 1} of ${this.count}: ${asSentence(error.message)}${others}`;
    return new SurrealdbError(error.kind, sentence, error.facts);
  }
}

/** A failure as the user is told it, by what the text may have done and why its call was ended. */
function told(failure: unknown, run: Run, ending: Ending): unknown {
  if (!(failure instanceof SurrealdbError)) return failure;
  const { kind, message, facts } = failure;
  if (facts.unsettled === true && !run.reads) {
    return new SurrealdbError(
      kind,
      ending.why === undefined ? `${asSentence(message)} ${MAY_HAVE_RUN}` : STOPPED_WRITE,
    );
  }
  if (facts.at === undefined) return failure;
  const { line, column } = facts.at;
  const position = positionOf(run.text, line - (run.inBlock ? BLOCK_LINES : 0), column);
  return new SurrealdbError(kind, message, facts, position);
}

interface Page {
  readonly offset: number;
  readonly limit: number;
}

const pageOf = (page: PageBound): Page =>
  "unlimited" in page ? { offset: 0, limit: Number.POSITIVE_INFINITY } : { offset: page.offset, limit: page.limit };

type Answered = Pick<ExecuteAnswer, "results" | "warnings" | "pageApplied">;

/** What a single value that is no record and no cell is answered as. */
const NOTHING = (): ResultSource => rowsSource([], [], 0);

const isNone = (values: readonly WireValue[]): boolean => values[0]?.value === "none";

/** The rows of one read as Studio pulls them, the call ended once the page is full. */
class PagedRead {
  private readonly maker = new RowMaker();
  private waiting: Iterator<Rows> | undefined;
  private passed = 0;
  private given = 0;
  private last = false;

  constructor(
    private readonly statements: Statements,
    private readonly page: Page,
  ) {}

  /** The next rows, at least one of them unless they are the last. */
  async read(): Promise<RowBatch> {
    for (;;) {
      if (this.given >= this.page.limit) return { rows: [], done: true };
      const made = this.waiting?.next();
      if (made !== undefined && made.done !== true) {
        const { rows, newColumns } = made.value;
        this.given += rows.length;
        return {
          rows,
          done: this.given >= this.page.limit,
          ...(newColumns.length === 0 ? {} : { newColumns }),
        };
      }
      // oxlint-disable-next-line no-await-in-loop -- one reader takes the answer's frames in their order.
      const frame = await this.statements.next();
      if (frame === undefined) {
        const failure = this.statements.failure(true);
        if (failure !== undefined) throw failure;
        this.last = true;
        return { rows: [], done: true };
      }
      const from = Math.max(this.page.offset - this.passed, 0);
      this.passed += frame.values.length;
      this.waiting = this.maker.rows(frame.values.slice(from, from + this.page.limit - this.given));
    }
  }

  /** The number of the statement's rows where these are all of them. */
  get rowCount(): number | undefined {
    return this.last && this.page.offset === 0 && this.given < this.page.limit ? this.given : undefined;
  }
}

/** One text as the editor's run: its call, its ending and what lets go of both. */
class Running {
  private readonly answer: Answer;
  readonly statements: Statements;

  constructor(
    readonly run: Run,
    client: Client,
    private readonly ending: Ending,
    private readonly letGo: () => void,
  ) {
    const text = run.inBlock ? `${BLOCK_START}${run.text}${BLOCK_END}` : run.text;
    this.answer = client.query({ text, scope: run.scope }, ending);
    this.statements = new Statements(this.answer, run);
  }

  /**
   * Reads a text that may write to its end although `failure` ended its reading: what is wrong with the answer alone
   * must not undo what the text does.
   */
  async finish(failure: unknown): Promise<unknown> {
    if (this.run.reads || !(failure instanceof SurrealdbError)) return failure;
    const { kind, message, facts } = failure;
    if (facts.answered === true) return failure;
    try {
      await this.answer.drain();
    } catch (error) {
      // A stop that came meanwhile is what is told; a call that had failed already fails here again.
      if (this.ending.why !== undefined) return error;
    }
    return new SurrealdbError(kind, message, { unsettled: true });
  }

  /** Lets go of the run, whose call ends where it has not ended. */
  over(): void {
    this.answer.close();
    this.ending.over();
    this.letGo();
  }

  /** The failure as it is told; the run is over with it. */
  failed(error: unknown): unknown {
    const failure = told(error, this.run, this.ending);
    this.over();
    return failure;
  }
}

/** Answers one read while its rows come. */
async function answerRead(running: Running, page: Page): Promise<Answered> {
  const read = new PagedRead(running.statements, page);
  let first: RowBatch | undefined = await read.read();
  if (first.done) running.over();
  const source = readerSource(
    first.newColumns ?? [],
    {
      async read() {
        if (first !== undefined) {
          const { rows, done } = first;
          first = undefined;
          return { rows, done };
        }
        try {
          const batch = await read.read();
          if (batch.done) running.over();
          return batch;
        } catch (error) {
          throw toThrown(running.failed(error));
        }
      },
      async close() {
        running.over();
        const { rowCount } = read;
        return rowCount === undefined ? {} : { rowCount };
      },
    },
    { sparseRows: true },
  );
  return { results: [source], warnings: [], pageApplied: true };
}

interface Whole {
  /** What the first statements that answered something answered, at most `MAX_RESULTS` of them, in their order. */
  readonly held: readonly (readonly [number, HeldRows])[];
  /** How many statements answered something. */
  readonly answered: number;
}

/** What the statements answered, read to the end of the text. */
async function readWhole(statements: Statements, page: Page): Promise<Whole> {
  const room = new Room(MAX_HELD_MIB * MIB);
  const results = new Map<number, HeldRows>();
  let answered = 0;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one reader takes the answer's frames in their order.
    const frame = await statements.next();
    if (frame === undefined) break;
    const { index, values, single, last } = frame;
    if (single && isNone(values)) continue;
    if (last) answered += 1;
    let held = results.get(index);
    if (held === undefined && results.size < MAX_RESULTS) {
      held = new HeldRows(room, page.offset, page.limit);
      results.set(index, held);
    }
    held?.add(values);
  }
  return { held: [...results].sort(([a], [b]) => a - b), answered };
}

/** Reads a text to its end and answers what it held of it. */
async function answerWhole(running: Running, page: Page): Promise<Answered> {
  const { run, statements } = running;
  const alone = statements.count === 1;
  let whole: Whole;
  try {
    whole = await readWhole(statements, alone ? page : { ...page, offset: 0 });
  } catch (error) {
    throw await running.finish(error);
  }
  const failure = statements.failure(run.together);
  if (failure !== undefined) throw failure;
  const messages: string[] = [];
  const { held: shown, answered } = whole;
  if (answered === 0) return { results: [NOTHING()], warnings: [{ message: ANSWERED_NONE }], pageApplied: alone };
  if (answered > 1) {
    messages.push(
      `This text answered ${words(answered)} results. Where only the first is shown, run another statement by itself to see its result.`,
    );
  }
  for (const [index, held] of shown) {
    if (alone && held.cut) {
      messages.push(
        `Only the first ${words(held.count)} rows are shown: this statement was read to its end, and its answer takes more than ${MAX_HELD_MIB} MiB.`,
      );
    } else if (!alone && held.partial) {
      messages.push(
        `Only the first ${words(held.count)} rows of statement ${index + 1} are shown. Run it alone to read on.`,
      );
    }
  }
  if (shown.length < answered) {
    messages.push(`Only the first ${MAX_RESULTS} of ${words(answered)} results are answered.`);
  }
  return {
    results: shown.map(([, held]) => held.source()),
    warnings: messages.map((message) => ({ message })),
    pageApplied: alone,
  };
}

/** How long a run may take: its own bound, or what is left of the call without what its answer needs. */
function timeOf(ctx: CallContext, bound = Number.POSITIVE_INFINITY): number {
  const left = ctx.deadline - Date.now();
  return Math.min(bound, left - Math.min(KEPT_MS, left * KEPT_SHARE));
}

export async function runStatement(
  session: RunSession,
  { statement, page: asked, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  const run = prepare(session, statement);
  const page = pageOf(asked);
  const ending = createEnding(ctx, timeOf(ctx, session.statementTimeoutMs));
  let running: Running | undefined;
  try {
    running = new Running(run, session.client, ending, session.runs.start(runId, ending));
    const { statements } = running;
    await statements.begin();
    if (run.reads && statements.count === 1 && (await statements.beginsList())) return await answerRead(running, page);
    const answer = await answerWhole(running, page);
    running.over();
    return answer;
  } catch (error) {
    if (running === undefined) {
      ending.over();
      throw error;
    }
    throw running.failed(error);
  }
}
