/**
 * The page in the text. A search without a LIMIT answers 20 rows, and none answers more than `max_matches` of them, 1,000
 * where nothing is said, so the package writes both where the user wrote neither. What it adds goes in at the place of a
 * piece (text.ts) and never by a search in the text, so nothing the user wrote is changed.
 */
import type { PageBound } from "@libredb/provider-sdk/calls";
import { ManticoreError } from "./errors";
import { fromOf, isGrammar, lower, type Piece, type Statement, wordAt } from "./text";

/** Where the rows of a page may end: the server holds all of them up to there in memory. */
export const LAST_ROW = 1_000_000;
/** What the server keeps of a search where nothing is said. */
const KEPT = 1_000;
const META = ";SHOW META";

const TOO_FAR = `Manticore keeps the rows of a search in memory, and this package asks for at most the first ${LAST_ROW.toLocaleString("en-US")}. Narrow the search with WHERE, for example id > the last one, with ORDER BY id ASC. Nothing was sent.`;

export interface Paged {
  readonly sent: string;
  /** What was put into the statement: each text with its place in the statement as the user wrote it. */
  readonly added: readonly { readonly at: number; readonly text: string }[];
  /** Whether what the search kept is asked behind it. */
  readonly asksMeta: boolean;
  /** Whether the rows are those of the page. */
  readonly applied: boolean;
  /** The rows that may come at most and those passed over, where the text says so in plain numbers. */
  readonly window: { readonly offset: number; readonly limit: number } | undefined;
}

const isSign = (piece: Piece | undefined, value: string): boolean => piece?.kind === "sign" && piece.value === value;

/** What a SELECT says behind its FROM, each the place of a piece or undefined. */
interface Clauses {
  readonly limit: number | undefined;
  readonly option: number | undefined;
  /** The piece the search itself ends before: a FACET, a hint, or the end. */
  readonly end: number;
}

function clausesOf(pieces: readonly Piece[], from: number): Clauses {
  let [limit, option]: (number | undefined)[] = [];
  for (let at = from + 1; at < pieces.length; at += 1) {
    if (isSign(pieces[at], "/*+")) return { limit, option, end: at };
    if (pieces[at]?.depth !== 0 || !isGrammar(pieces, at)) continue;
    const word = wordAt(pieces, at);
    if (word === "FACET") return { limit, option, end: at };
    if (word === "LIMIT") limit ??= at;
    // OPTION is no reserved word, so a column may have the name: the clause goes on with a setting and its value.
    const named = pieces[at + 1]?.kind;
    if (word === "OPTION" && (named === "word" || named === "name") && isSign(pieces[at + 2], "=")) option ??= at;
  }
  return { limit, option, end: pieces.length };
}

const numberAt = (pieces: readonly Piece[], at: number): number | undefined => {
  const piece = pieces[at];
  const value = piece?.kind === "number" && /^\d+$/.test(piece.value) ? Number(piece.value) : undefined;
  return value !== undefined && Number.isSafeInteger(value) ? value : undefined;
};

/** The place of `max_matches` in the OPTION of a search, or -1. */
const keptAt = (settings: readonly Piece[]): number =>
  settings.findIndex(
    ({ kind, value, depth }, at) =>
      depth === 0 &&
      (kind === "word" || kind === "name") &&
      lower(value) === "max_matches" &&
      isSign(settings[at + 1], "="),
  );

/** How many groups the server keeps while it goes through a search with GROUP BY, or undefined for any other search. */
export function groupsKept({ pieces }: Statement, { applied, window }: Pick<Paged, "applied" | "window">) {
  const from = fromOf(pieces);
  if (from === -1 || isSign(pieces[from + 1], "(")) return undefined;
  const { option, end } = clausesOf(pieces, from);
  const isGrouped = pieces.slice(0, end).some(({ depth }, at) => {
    const by = pieces[at + 1]?.kind === "number" ? at + 2 : at + 1;
    return at > from && depth === 0 && wordAt(pieces, at) === "GROUP" && wordAt(pieces, by) === "BY";
  });
  if (!isGrouped) return undefined;
  const settings = pieces.slice(option ?? end, end);
  const own = keptAt(settings);
  if (own !== -1) return numberAt(settings, own + 2);
  return applied && window !== undefined ? Math.max(KEPT, window.offset + window.limit) : KEPT;
}

/** The user's own LIMIT, in its three forms. */
function ownWindow(pieces: readonly Piece[], at: number): Paged["window"] {
  const [first, second] = [numberAt(pieces, at + 1), numberAt(pieces, at + 3)];
  if (first === undefined) return undefined;
  if (isSign(pieces[at + 2], ",")) return second === undefined ? undefined : { offset: first, limit: second };
  if (wordAt(pieces, at + 2) !== "OFFSET") return { offset: 0, limit: first };
  return second === undefined ? undefined : { offset: second, limit: first };
}

/** The rows `page` asks for; one more than the last allowed is asked where every row is. */
function windowOf(page: PageBound): { readonly offset: number; readonly limit: number } {
  if ("unlimited" in page) return { offset: 0, limit: LAST_ROW + 1 };
  // Studio asks for one row more than it shows, which says whether another page follows.
  if (page.offset + page.limit > LAST_ROW + 1) throw new ManticoreError("offset-unsupported", TOO_FAR);
  return { offset: page.offset, limit: page.limit };
}

/** Whether the table behind FROM is one the server's second process makes up, which takes no LIMIT and no SHOW META. */
const isMadeUp = (pieces: readonly Piece[], from: number): boolean =>
  lower(pieces[from + 1]?.value ?? "") === "information_schema" && isSign(pieces[from + 2], ".");

/**
 * `statement` with the page in it, where it is a search that takes one.
 *
 * @throws {ManticoreError} For a page past the last row this package asks for.
 */
export function withPage({ text, pieces }: Statement, page: PageBound): Paged {
  const from = fromOf(pieces);
  if (from === -1 || isMadeUp(pieces, from)) {
    return { sent: text, added: [], asksMeta: false, applied: false, window: undefined };
  }
  const { limit, option, end } = clausesOf(pieces, from);
  const behind = { at: text.length, text: META };
  if (isSign(pieces[from + 1], "(") || limit !== undefined) {
    const window = limit === undefined ? undefined : ownWindow(pieces, limit);
    return { sent: text + META, added: [behind], asksMeta: true, applied: false, window };
  }
  const window = windowOf(page);
  const needed = window.offset + window.limit;
  const settings = pieces.slice(option ?? end, end);
  const more = needed > KEPT && keptAt(settings) === -1 ? `max_matches=${needed}` : undefined;
  const added: { at: number; text: string }[] = [];
  const before = pieces[option ?? end];
  const place = before?.start ?? text.length;
  const alone = more !== undefined && option === undefined ? ` OPTION ${more}` : "";
  added.push({ at: place, text: ` LIMIT ${window.offset},${window.limit}${alone}${before === undefined ? "" : " "}` });
  if (more !== undefined && option !== undefined) {
    added.push({ at: (pieces[option + 1] as Piece).start, text: `${more}, ` });
  }
  added.push(behind);
  let sent = "";
  let done = 0;
  for (const { at, text: piece } of added) {
    sent += text.slice(done, at) + piece;
    done = at;
  }
  return { sent, added, asksMeta: true, applied: true, window };
}
