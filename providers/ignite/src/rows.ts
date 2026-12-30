/**
 * The rows of an editor's statement, read part by part as Studio asks for them, and the page of them it asked for.
 *
 * The statement is sent as it was typed, so a later page runs it again and passes over the rows before it. No row is
 * built for one that is passed over.
 */
import {
  type Column,
  type PageBound,
  type ResultSource,
  type RowBatch,
  readerSource,
  type SourceEnd,
} from "@libredb/provider-sdk/calls";
import { AnswerError, ConnectionLostError, connectionError } from "./errors";
import { classWord, nameValue } from "./names";
import { type Part, readPart } from "./parts";
import { MAX_EMPTY_PARTS, readerOf, readOne } from "./reads";
import type { Session, StatementAnswer } from "./session";
import { shownSentence } from "./shown";
import { type Zone, zoneOf } from "./times";
import { type Cell, JavaClass, Moment, typeWord } from "./values";

/** The rows of one part, so that a part stays small on both sides. */
const EDITOR_PART_ROWS = 128;
/** What is built at once: this many rows, or as many as hold about this many bytes. */
const BATCH_ROWS = 1_000;
const BATCH_BYTES = 1_048_576;
const MAX_NOTICES = 100;

const BROKE_OFF = "The connection broke off before the result's end, so the rows shown are not all.";
const ZONE_UNKNOWN = "The server names no time zone this package knows, so dates and times are shown in UTC.";
const NEVER_ENDS = "The server answers one part after another without a row, so the reading was ended.";

/** The rows to ask for at once, which the server keeps to for the whole result. */
export function partRowsOf(page: PageBound): number {
  return "unlimited" in page ? EDITOR_PART_ROWS : Math.max(1, Math.min(EDITOR_PART_ROWS, page.offset + page.limit));
}

/** The names as the editor shows them: one that comes again gets the first free number behind it. */
export function namesOf(columns: readonly string[]): readonly string[] {
  const taken = new Set(columns);
  const seen = new Map<string, number>();
  return columns.map((name) => {
    let count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    if (count === 1) return name;
    while (taken.has(`${name} (${count})`)) count += 1;
    seen.set(name, count);
    taken.add(`${name} (${count})`);
    return `${name} (${count})`;
  });
}

/** The zone of the node, which no answer states and the words of a date depend on. */
async function readZone(session: Session): Promise<Zone> {
  try {
    const name = await readOne(
      readerOf(session),
      `SELECT "VALUE" FROM SYS.NODE_ATTRIBUTES WHERE NODE_ID = ${nameValue(session.node)} AND NAME = 'user.timezone'`,
    );
    return zoneOf(typeof name === "string" ? name : undefined);
  } catch (error) {
    if (error instanceof AnswerError) return zoneOf(undefined);
    throw error;
  }
}

function bytesOf(cell: unknown): number {
  return typeof cell === "string" || cell instanceof Uint8Array ? cell.length : 8;
}

export interface RowsInput {
  readonly session: Session;
  readonly answer: Pick<StatementAnswer, "cursor" | "columns">;
  /** The first part, which came with the answer. */
  readonly part: Part;
  readonly page: PageBound;
  /** Called once, as the rows are closed. */
  readonly closed: () => void;
}

export interface Rows {
  readonly source: ResultSource;
  /** What a reader of the rows should know, as far as the first part tells it. */
  readonly notices: readonly string[];
}

/** The source over a result, once a part with a row of the page came or its end is known. */
export async function rowsOf({ session, answer, part: first, page, closed }: RowsInput): Promise<Rows> {
  const names = namesOf(answer.columns);
  const partRows = partRowsOf(page);
  let zone: Zone | undefined;
  const offset = "unlimited" in page ? 0 : page.offset;
  let left = "unlimited" in page ? Number.POSITIVE_INFINITY : page.limit;
  let part = first;
  let at = Math.min(offset, first.rows);
  let toPass = offset - at;
  let answered = 0;
  const noNumbers = new Set<number>();

  const prepare = async (): Promise<void> => {
    if (part.moments) zone ??= await readZone(session);
    for (const column of part.noNumbers) noNumbers.add(column);
  };
  const shown = (cell: Cell): unknown => {
    if (cell instanceof Moment) return zone!.words(cell);
    if (cell instanceof JavaClass) return classWord(cell.hash);
    return typeof cell === "number" && !Number.isFinite(cell) ? String(cell) : cell;
  };
  /** Goes on to a part that has a row of the page, or to the end of the result. */
  const advance = async (): Promise<void> => {
    if (left === 0) return;
    let empty = 0;
    while (at === part.rows) {
      if (part.failure !== undefined) throw part.failure;
      if (!part.more) return;
      part = readPart(await session.next(answer.cursor), names.length, partRows);
      empty = part.rows === 0 ? empty + 1 : 0;
      if (empty === MAX_EMPTY_PARTS) throw connectionError(NEVER_ENDS);
      at = Math.min(toPass, part.rows);
      toPass -= at;
      if (at < part.rows) await prepare();
    }
  };
  const goOn = (): Promise<void> =>
    advance().catch((error: unknown) => {
      throw error instanceof ConnectionLostError ? connectionError(BROKE_OFF) : error;
    });
  const isEnd = (): boolean => at === part.rows && !part.more && part.failure === undefined;

  const read = async (): Promise<RowBatch> => {
    await goOn();
    const rows: unknown[][] = [];
    let bytes = 0;
    while (at < part.rows && left > 0 && rows.length < BATCH_ROWS && bytes < BATCH_BYTES) {
      const row = part.row(at).map(shown);
      for (const cell of row) bytes += bytesOf(cell);
      rows.push(row);
      at += 1;
      left -= 1;
    }
    answered += rows.length;
    return { rows, done: isEnd() || left === 0 };
  };

  const noticesNow = (): readonly string[] =>
    [
      ...(zone?.known === false ? [ZONE_UNKNOWN] : []),
      ...[...noNumbers].map((column) => `${names[column]} holds NaN or an infinity, shown as text.`),
    ]
      .slice(0, MAX_NOTICES)
      .map(shownSentence);

  if (at < part.rows) await prepare();
  await goOn();
  const columns: readonly Column[] = names.map((name, column) => {
    const value = part.first(column);
    return { name, ...(value === undefined ? {} : { type: typeWord(value.code, value.cell) }) };
  });
  const notices = noticesNow();

  const close = async (): Promise<SourceEnd> => {
    const ended = isEnd();
    closed();
    const later = noticesNow().filter((notice) => !notices.includes(notice));
    return {
      ...(ended && offset === 0 ? { rowCount: answered } : {}),
      ...(later.length === 0 ? {} : { warnings: later.map((message) => ({ message })) }),
    };
  };
  return { source: readerSource(columns, { read, close }), notices };
}
