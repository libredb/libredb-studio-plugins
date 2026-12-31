/**
 * The second read: the user's own SELECT with one of the package's around it, that asks for each value as text. The
 * API writes a null number as 0, and a text keeps the difference.
 *
 * The user's text is changed in three places and no other. An outermost ORDER BY without a TOP needs one, since a query
 * within another takes no order without it. A WITH list moves in front, since a WITH within another is refused. And a
 * LIMIT, OFFSET or FETCH behind the ORDER BY moves to the outer SELECT, since it cannot stand with a TOP.
 */
import type { HeadColumn } from "./answer";
import { partnersOf, withList } from "./read-only";
import type { Statement, Token } from "./statement";
import { type Family, familyOf, STREAM_LIMIT } from "./values";

const NAME = "studio_rows";

/** A text that another SELECT can go around, in its parts. */
export interface Wrappable {
  /** The user's own WITH list, without the word. */
  readonly list: string;
  readonly query: string;
  /** What moves behind the outer SELECT. */
  readonly bound: string;
}

const isWord = (token: Token | undefined, ...words: readonly string[]): boolean =>
  token?.kind === "word" && words.includes(token.text);

/** The words that may stand between SELECT and TOP, beside DISTINCT and ALL. */
const HINTS = ["%NOFPLAN", "%NOLOCK", "%NORUNTIME", "%PROFILE", "%PROFILE_ALL"];

/** The place of the first token behind the words of SELECT itself, where a TOP stands. */
function behindSelect(tokens: readonly Token[], partners: ReadonlyMap<number, number>, select: number): number {
  let at = select + 1;
  while (isWord(tokens[at], ...HINTS)) at++;
  if (isWord(tokens[at], "ALL")) return at + 1;
  if (!isWord(tokens[at], "DISTINCT")) return at;
  at++;
  if (!isWord(tokens[at], "BY") || tokens[at + 1]?.text !== "(") return at;
  return (partners.get(at + 1) ?? tokens.length) + 1;
}

/** The parts of a read another SELECT can go around, or undefined for one it cannot. */
export function wrappable({ text, tokens }: Statement): Wrappable | undefined {
  if (tokens.some((token) => token.text.toLowerCase().replaceAll('"', "") === NAME)) return undefined;
  const partners = partnersOf(tokens);
  let select = 0;
  let list = "";
  if (isWord(tokens[0], "WITH")) {
    const found = withList(tokens, partners, 0);
    const last = found === undefined ? undefined : tokens[found.behind - 1];
    if (found === undefined || last === undefined) return undefined;
    select = found.behind;
    list = text.slice((tokens[0] as Token).end, last.end).trim();
  }
  const first = tokens[select];
  if (first === undefined || !isWord(first, "SELECT")) return undefined;
  const outer = tokens.flatMap((token, at) => (at > select && token.depth === 0 ? [at] : []));
  const order = outer.find((at) => isWord(tokens[at], "ORDER") && isWord(tokens[at + 1], "BY"));
  if (order === undefined) return { list, query: text.slice(first.start), bound: "" };
  if (outer.some((at) => isWord(tokens[at], "UNION", "EXCEPT", "INTERSECT"))) return undefined;
  const head = behindSelect(tokens, partners, select);
  if (isWord(tokens[head], "TOP")) return { list, query: text.slice(first.start), bound: "" };
  const top = tokens[head - 1] as Token;
  const limit = outer.find((at) => at > order + 2 && isWord(tokens[at], "LIMIT", "OFFSET", "FETCH"));
  const cut = limit === undefined ? text.length : (tokens[limit] as Token).start;
  return {
    list,
    query: `${text.slice(first.start, top.end)} TOP ALL${text.slice(top.end, cut)}`,
    bound: text.slice(cut),
  };
}

const asText = (column: string): string => `${column} || ''`;
const inFront = (value: string): string => `CHAR(2) || ${value}`;
const part = (column: string): string => `SUBSTRING(${column}, 1, ${STREAM_LIMIT})`;
const written = (column: string): string => `%ODBCOUT(${column})`;

/** How the second read asks for a value of each family. Each form keeps what the first answer would show. */
const WRITTEN: Readonly<Record<Family, (column: string) => string>> = Object.freeze({
  integer: asText,
  decimal: asText,
  double: asText,
  bit: asText,
  guid: asText,
  text: inFront,
  stream: (column) => inFront(part(column)),
  byteStream: (column) => inFront(part(column)),
  date: written,
  time: written,
  timestamp: written,
  bytes: inFront,
});
/** The same for a read whose own answer the API could not write: a vector has no other form that is a text. */
const WRITTEN_ANEW: typeof WRITTEN = Object.freeze({ ...WRITTEN, text: (column) => inFront(written(column)) });

const opening = ({ list }: Wrappable): string => `WITH ${list === "" ? "" : `${list}\n, `}${NAME}`;

/** The second read of `parts`, whose first answer had `columns`; `unwritten` where the API could not write that one. */
export function secondRead(parts: Wrappable, columns: readonly HeadColumn[], unwritten = false): string {
  const forms = unwritten ? WRITTEN_ANEW : WRITTEN;
  const names = columns.map((_, at) => `c${at + 1}`);
  const values = columns.map((column, at) => `${forms[familyOf(column)](`c${at + 1}`)} AS c${at + 1}`);
  const bound = parts.bound === "" ? "" : `\n${parts.bound}`;
  return `${opening(parts)} (${names.join(", ")}) AS (${parts.query}\n) SELECT ${values.join(", ")} FROM ${NAME}${bound}`;
}

/** The read that answers only the columns of `parts`, for one whose own answer the API could not write. */
export function columnsRead(parts: Wrappable): string {
  return `${opening(parts)} AS (${parts.query}\n) SELECT * FROM ${NAME} WHERE 1 = 0`;
}
