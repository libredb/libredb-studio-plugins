/**
 * Who sent a statement, read from the comment the sending tool wrote into it.
 *
 * Many libraries can name, in a block comment in front of a statement or at its end, the application and the page, the
 * job or the tool that sends it. `readStatementSender` takes that comment out of the statement and answers what it says
 * beside the statement that is left. It walks the text with the span reader under the engine's own grammar, so a
 * comment inside a string, behind a line comment or inside another comment is never taken for one of the statement's.
 *
 * The statement says this of itself: anybody who can send a statement can write any name.
 */
import type { StatementSender, StatementTag } from "../calls/types";
import { readSqlSpan, type SqlSpanGrammar, type SqlSpanKind } from "./spans";

/**
 * The bounds of a sender, in UTF-16 code units and, for `comments` and `tags`, in comments and pairs: the block comments
 * of the text, the comment that is read, its pairs, a key, every other text, and the statement that is left. More
 * comments, a longer comment, a longer key or more pairs is no sender; a longer text or statement is cut.
 */
export const STATEMENT_SENDER_MAX = Object.freeze({
  comments: 64,
  comment: 4096,
  tags: 32,
  key: 64,
  text: 128,
  statement: 500,
});

/** The keys that name the application or the agent, and the ones that name its page, job or tool: the first counts. */
const NAME_KEYS = ["client.agent.id", "client", "application", "applicationname", "app"];
const JOB_KEYS = ["tool.name", "job", "route"];

/** The keys one of which pairs without any quote must have, so that a remark such as `todo: later` stays one. */
const APPLICATION_KEYS = ["application", "applicationname"];

const KEY = `[A-Za-z_][A-Za-z0-9_.-]{0,${STATEMENT_SENDER_MAX.key - 1}}`;
const WHOLE_KEY = new RegExp(`^${KEY}$`);
/** One pair and the comma or the end behind it, its value in quotes, without them or absent; the next begins right there. */
const QUOTED_PAIR = new RegExp(`\\s*(${KEY})\\s*=\\s*(?:'((?:[^'\\\\]|\\\\.)*)'\\s*|([^\\s,'"]+)\\s*)?(,|$)`, "gsy");
const BARE_KEY = new RegExp(`^(${KEY})\\s*[=:]`);
/** The strings of a JSON text, whole, and the signs between its members. */
const JSON_TOKEN = /"(?:[^"\\]|\\.)*"|[{}[\]:,]/g;

/** The signs nobody can see, and the ones that change how a line is drawn. The braille blank is of no such class. */
const UNSEEN = /[\p{C}\p{Default_Ignorable_Code_Point}\u2800]/gu;

type Pair = readonly [key: string, value: string];

/** The first `most` code units of `text`, one less where the last would be the first half of a surrogate pair. */
function headOf(text: string, most: number): string {
  if (text.length <= most) return text;
  const last = text.charCodeAt(most - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? most - 1 : most);
}

/** A value as it is shown: on one line, without a sign nobody can see, and within its bound. */
function shown(value: string): string {
  const text = value.replace(/\s/g, " ").replace(UNSEEN, "").replace(/ +/g, " ").trim();
  if (text.length <= STATEMENT_SENDER_MAX.text) return text;
  return `${headOf(text, STATEMENT_SENDER_MAX.text - 3).trimEnd()}...`;
}

/**
 * A quoted value: `\x` is `x`, and percent signs are decoded, a doubled one read as one, where they all encode text.
 * `encoded` says that its comment encodes some sign with a percent sign: a plus sign is a blank there, since a writer
 * that encodes writes a plus sign of its own as `%2B`.
 */
function unquoted(value: string, encoded: boolean): string {
  const written = value.replace(/\\([\s\S])/g, "$1");
  try {
    return decodeURIComponent((encoded ? written.replaceAll("+", " ") : written).replace(/%%(?=[0-9A-Fa-f]{2})/g, "%"));
  } catch {
    return written;
  }
}

/**
 * The members of a JSON object. They are read from its text, not from the parsed value, which keeps one of two equal
 * keys without a word and rounds a long number.
 */
function jsonPairs(comment: string): readonly Pair[] | undefined {
  if (!comment.trimStart().startsWith("{")) return undefined;
  try {
    JSON.parse(comment);
  } catch {
    return undefined;
  }
  const pairs: Pair[] = [];
  let depth = 0;
  let from = 0;
  let key: string | undefined;
  for (const { 0: token, index } of comment.matchAll(JSON_TOKEN)) {
    if (token === "}" || token === "]") depth--;
    if (key !== undefined && (depth === 0 || (depth === 1 && token === ","))) {
      const value = comment.slice(from, index).trim();
      pairs.push([key, value.startsWith('"') ? (JSON.parse(value) as string) : value]);
      key = undefined;
    }
    if (depth === 1 && token === ":") {
      key = JSON.parse(comment.slice(from, index)) as string;
      if (!WHOLE_KEY.test(key)) return undefined;
    }
    if (token === "{" || token === "[") depth++;
    if (depth === 1 && (token === "{" || token === ":" || token === ",")) from = index + 1;
  }
  return pairs;
}

/** `key='value'` by commas, a value without quotes among them where at least one has them. */
function quotedPairs(comment: string): readonly Pair[] | undefined {
  const pairs: Pair[] = [];
  const encoded = /%[0-9A-Fa-f]{2}/.test(comment);
  let quoted = false;
  let whole = false;
  for (const [, key = "", inQuotes, bare = "", behind] of comment.matchAll(QUOTED_PAIR)) {
    if (pairs.length === STATEMENT_SENDER_MAX.tags) return undefined;
    quoted ||= inQuotes !== undefined;
    pairs.push([key, inQuotes === undefined ? bare : unquoted(inQuotes, encoded)]);
    whole = behind === "";
  }
  return quoted && whole ? pairs : undefined;
}

/** `key=value` or `key:value` by commas, no value in quotes, where one key names an application. */
function barePairs(comment: string): readonly Pair[] | undefined {
  const pairs: Pair[] = [];
  for (const piece of comment.split(",")) {
    const text = piece.trim();
    const key = BARE_KEY.exec(text);
    if (key === null) return undefined;
    const value = text.slice(key[0].length).trim();
    if (value.startsWith("'") || value.startsWith('"')) return undefined;
    pairs.push([key[1] ?? "", value]);
  }
  return pairs.some(([key]) => APPLICATION_KEYS.includes(key.toLowerCase())) ? pairs : undefined;
}

/** The sender the text between `/*` and `*\/` names, or undefined where it has no form that is read or names nobody. */
function senderOf(comment: string): StatementSender | undefined {
  if (comment.length > STATEMENT_SENDER_MAX.comment) return undefined;
  const pairs = jsonPairs(comment) ?? quotedPairs(comment) ?? barePairs(comment);
  if (pairs === undefined || pairs.length > STATEMENT_SENDER_MAX.tags) return undefined;
  const said = new Map<string, string>();
  const tags: StatementTag[] = [];
  for (const [key, raw] of pairs) {
    const compared = key.toLowerCase();
    if (said.has(compared)) return undefined;
    const value = shown(raw);
    said.set(compared, value);
    if (value !== "") tags.push({ key, value });
  }
  /** The value of the first of `keys` that has one: an empty value names nobody. */
  const first = (...keys: readonly string[]): string | undefined =>
    keys.map((key) => said.get(key)).find((value) => value !== undefined && value !== "");
  const controller = first("controller");
  const action = first("action");
  const handler = controller !== undefined && action !== undefined ? shown(`${controller}#${action}`) : controller;
  // A server is who sent it only where it ran a tool: beside anything else it says where a page is served.
  const name = first(...NAME_KEYS) ?? (first("tool.name") === undefined ? undefined : first("server"));
  const part = first(...JOB_KEYS) ?? handler ?? first("node_id");
  if (name === undefined && part === undefined) return undefined;
  return { ...(name === undefined ? {} : { name }), ...(part === undefined ? {} : { part }), tags };
}

/** A block comment of a statement: where it stands, where the white space before it begins, and whether it is at an edge. */
interface PlacedComment {
  readonly from: number;
  readonly to: number;
  readonly gap: number;
  readonly atEdge: boolean;
}

/**
 * The closed block comments of `text`, each `atEdge` where no code stands before it or none behind it. White space,
 * comments and semicolons are no code. A span the text ends inside of is code, so a text a server cut has no comment at
 * its end.
 */
function commentsOf(text: string, grammar: SqlSpanGrammar): readonly PlacedComment[] {
  const comments: Omit<PlacedComment, "atEdge">[] = [];
  // How many comments stand before the first code, undefined while none was read, and before the last.
  let inFront: number | undefined;
  let beforeCode = 0;
  let gap = 0;
  for (let at = 0; at < text.length;) {
    const span = readSqlSpan(text, at, grammar);
    const end = span?.end ?? at + 1;
    const closed = span?.terminated !== false;
    if (span?.kind === "block-comment" && closed) comments.push({ from: at, to: end, gap });
    else if (span === null ? text[at] !== ";" : !isBlank(span.kind)) {
      inFront ??= comments.length;
      beforeCode = comments.length;
    }
    if (span?.kind !== "whitespace") gap = end;
    at = end;
  }
  const leading = inFront ?? comments.length;
  return comments.map((comment, index) => ({ ...comment, atEdge: index < leading || index >= beforeCode }));
}

function isBlank(kind: SqlSpanKind): boolean {
  return kind === "whitespace" || kind === "line-comment";
}

/**
 * `text`, a statement as its server holds it, read under `grammar`, its engine's: the statement, at most
 * `STATEMENT_SENDER_MAX.statement` characters of it, and who it says sent it, if it says so.
 *
 * The sender is read from a block comment in front of the statement or at its end, in one of four forms: a JSON object,
 * `key='value'`, `key=value` and `key:value`, the last two only where a key names an application. That comment is taken
 * out of the statement. Where no comment names a sender, where two do, where the one that does stands between two words
 * or two statements, or where the text holds more than `STATEMENT_SENDER_MAX.comments` of them, no sender is answered
 * and the statement keeps every comment.
 */
export function readStatementSender(
  text: string,
  grammar: SqlSpanGrammar,
): { readonly statement: string; readonly sender?: StatementSender } {
  const unnamed = { statement: headOf(text, STATEMENT_SENDER_MAX.statement) };
  let mark: PlacedComment | undefined;
  let sender: StatementSender | undefined;
  const comments = commentsOf(text, grammar);
  if (comments.length > STATEMENT_SENDER_MAX.comments) return unnamed;
  for (const comment of comments) {
    const named = senderOf(text.slice(comment.from + 2, comment.to - 2));
    if (named === undefined) continue;
    if (sender !== undefined) return unnamed;
    mark = comment;
    sender = named;
  }
  if (mark === undefined || sender === undefined || !mark.atEdge) return unnamed;
  const statement = (text.slice(0, mark.gap) + text.slice(mark.to)).trim();
  return statement === "" ? unnamed : { statement: headOf(statement, STATEMENT_SENDER_MAX.statement), sender };
}
