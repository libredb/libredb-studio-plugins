/**
 * The places where the server cuts a text by a line and a column: around a TQL query in WITH, around its PromQL, which
 * begins behind its first brackets and ends at its own AS or with the text, and around the query of a flow, whose text
 * it keeps up to the `;`.
 *
 * It takes a column for a count of bytes and a line end for one byte. So each byte a letter has beyond its first, in
 * the line of the place, and each line end of two signs in front of it move the cut one byte to the front. That is
 * nothing where white space stands there. Where it is more, the server would run or keep another text.
 */
import { endOfRoom, OUTSIDE_ASCII, type Pieces, SIGN, wordAt } from "./text";

/** An AS may stand directly behind a number. */
const ALIASES = /(?<![a-z_])as(?!\w)/gi;
const IS_SPACE = /[ \t\r\n]/;

/** How many bytes the letters of `text` have beyond one each. */
function moreBytes(text: string): number {
  if (!OUTSIDE_ASCII.test(text)) return 0;
  // A letter of four bytes is two units of a text here.
  const pairs = text.match(/[\ud800-\udbff]/g)?.length ?? 0;
  return Buffer.byteLength(text, "utf8") - (text.length - pairs);
}

/**
 * Tells of one place after the other whether the cut there takes more than white space and `spare` bytes, in the text
 * that begins at `from`. A cut that is not moved is never one.
 */
function cutsOf(text: string, from = 0): (place: number, spare?: number) => boolean {
  let [read, lineEnds, letters] = [from, 0, 0];
  return (place, spare = 0) => {
    const part = text.slice(read, place);
    const line = part.lastIndexOf("\n") + 1;
    lineEnds += part.split("\r\n").length - 1;
    letters = (line === 0 ? letters : 0) + moreBytes(part.slice(line));
    read = place;
    if (lineEnds + letters === 0) return false;
    const moved = lineEnds + letters - spare;
    let room = 0;
    while (room < moved && IS_SPACE.test(text[place - 1 - room] ?? "")) room += 1;
    return room < moved;
  };
}

/** The server takes the sign in front of the PromQL with it, so one byte less is to spare there. */
const IN_FRONT = -1;

const isSign = ({ text, kinds, starts }: Pieces, at: number, sign: string): boolean =>
  kinds[at] === SIGN && text[starts[at] as number] === sign;

/** Where the PromQL begins of the TQL whose first word is the piece `tql`: behind its brackets, if it has any. */
function promqlOf(pieces: Pieces, tql: number): number {
  const { text, starts, ends } = pieces;
  let at = tql + 2;
  // Behind an EVAL these two are names of PromQL.
  const isPlan = /^(?:EXPLAIN|ANALYZE)$/.test(wordAt(pieces, tql + 1));
  if (isPlan && wordAt(pieces, at) === "VERBOSE") at += 1;
  if (isPlan && wordAt(pieces, at) === "FORMAT") at += 2;
  if (isSign(pieces, at, "(")) {
    let open = 0;
    do {
      if (isSign(pieces, at, "(")) open += 1;
      if (isSign(pieces, at, ")")) open -= 1;
      at += 1;
    } while (open > 0 && at < starts.length);
  }
  let begin = (starts[at] ?? ends.at(-1)) as number;
  // The server steps over commas there too.
  for (let read = -1; read !== begin;) {
    read = begin;
    begin = endOfRoom(text, begin);
    if (text[begin] === ",") begin += 1;
  }
  return begin;
}

/** What would be cut short of the statement whose first piece is `first`, or undefined where nothing would. */
export function cutShort(pieces: Pieces, first: number): "TQL" | "flow" | undefined {
  const { text, kinds, starts } = pieces;
  const isCutAt = cutsOf(text);
  if (pieces.isTql) {
    const promql = promqlOf(pieces, first);
    if (isCutAt(promql, IN_FRONT)) return "TQL";
    // PromQL is not read in pieces here, so an AS inside of its quotes counts too.
    const ends = [...text.matchAll(ALIASES)].filter(({ index }) => index > promql);
    return ends.some(({ index }) => isCutAt(index)) ? "TQL" : undefined;
  }
  const isFlow =
    wordAt(pieces, first) === "CREATE" && [first + 1, first + 3].some((at) => wordAt(pieces, at) === "FLOW");
  let isQueryRead = !isFlow;
  /** The brackets open in a TQL query, the one around it counted: a flow has none around it, and ends with the text. */
  let open = 0;
  /** The cuts of the PromQL. The server reads a TQL query in WITH as a text of its own. */
  let isCutInside = isCutAt;
  for (let at = first + 1; at < kinds.length; at += 1) {
    const [word, start] = [wordAt(pieces, at), starts[at] as number];
    if (isFlow && isSign(pieces, at, ";") && isCutAt(start, 1)) return "flow";
    if (!isQueryRead && wordAt(pieces, at - 1) === "AS") {
      isQueryRead = true;
      if (isCutAt(start)) return "flow";
    }
    if (open === 0) {
      if (word !== "TQL") continue;
      if (isSign(pieces, at - 1, "(") && wordAt(pieces, at - 2) === "AS") {
        open = 1;
        isCutInside = cutsOf(text, start);
        if (isCutAt(start)) return "TQL";
      } else if (isFlow && wordAt(pieces, at - 1) === "AS") open = Number.POSITIVE_INFINITY;
      if (open > 0 && /^(?:EVAL|EVALUATE)$/.test(wordAt(pieces, at + 1))) {
        if (isCutInside(promqlOf(pieces, at), IN_FRONT)) return "TQL";
      }
    } else if (isSign(pieces, at, "(")) open += 1;
    else if (isSign(pieces, at, ")")) {
      open -= 1;
      if (open === 0 && isCutAt(start)) return "TQL";
    } else if (word === "AS" && isCutInside(start)) return "TQL";
  }
  return undefined;
}

/** A backslash in front of a quote, which is an escape to PromQL and none to SQL. */
const ESCAPED_QUOTE = /\\["'`]/;
/** What stands in PromQL as the server's first reading has it: a text in quotes, a comment of SQL, and a line end. */
const OF_PROMQL = /(["'`])[^]*?(?:\1|$)|--[^\n]*\n?|\/\*[^]*?(?:\*\/|$)|\r\n/g;

const withoutReturns = (room: string): string => room.replaceAll("\r\n", " \n");

/**
 * The text with a space in place of the carriage return of each line end outside of quotes, so that it moves no cut. It
 * is as long as it was, so a place in it is the same place in what was typed.
 *
 * What stands in quotes is told as SQL has it. PromQL can have it otherwise, behind an escaped quote or a quote in one
 * of its comments. It takes a line end between backticks alone, so a text with both is left as it is.
 */
export function withLineFeeds({ text, starts, ends, isTql }: Pieces): string {
  if (text.includes("`") && (ESCAPED_QUOTE.test(text) || text.includes("#"))) return text;
  const parts: string[] = [];
  let read = 0;
  for (const [at, start] of starts.entries()) {
    parts.push(withoutReturns(text.slice(read, start)), text.slice(start, ends[at]));
    read = ends[at] as number;
  }
  const rest = text.slice(read);
  parts.push(
    isTql
      ? rest.replace(OF_PROMQL, (part) => (/^["'`]/.test(part) ? part : withoutReturns(part)))
      : withoutReturns(rest),
  );
  return parts.join("");
}
