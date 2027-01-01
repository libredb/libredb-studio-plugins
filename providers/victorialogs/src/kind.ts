/**
 * What a query of LogsQL answers, read from its text: lines, where every pipe keeps each line by itself and its
 * `_time`, so the answer can be read on by time; or rows, for everything else. A query taken for lines by mistake would
 * lose some without a word, and one taken for rows only loses its pages, so whatever is not known is rows.
 *
 * The tokens are cut as the server's lexer cuts them: words, quoted texts and single signs, with comments left out.
 */

interface Token {
  readonly raw: string;
  /** The text a quoted token stands for, and of any other the token itself. */
  readonly text: string;
  readonly quoted: boolean;
  /** Whether white space or a comment stands in front of it. */
  readonly blank: boolean;
}

export interface Reading {
  /** Undefined where the query reads lines, and otherwise what decided that it makes rows: an option or a pipe. */
  readonly rowsBy: string | undefined;
  /** Whether the text holds nothing but white space and comments. */
  readonly empty: boolean;
  /** Whether the name `_time` stands anywhere outside of a comment, as it does in a filter on it. */
  readonly namesTime: boolean;
  /** Whether an option of the query allows an answer from a part of the storage. */
  readonly allowsPartial: boolean;
  /** Whether an option moves the times of every line, so a line is read at another time than it is stored at. */
  readonly shiftsTime: boolean;
  /** Whether an option switches off the range a request states. */
  readonly ignoresRange: boolean;
  /** Whether a query stands inside of it, as in `app:in(error | fields app)`, which a request's range narrows too. */
  readonly holdsQuery: boolean;
  /** Whether a pipe stands behind its filter. */
  readonly hasPipes: boolean;
}

const WORD = /[\p{L}\p{N}_.]/u;
const BLANK = /\s/;
const TIME = "_time";

/** Where the word that begins at `at` ends, which is `at` where none begins there. */
function wordEnd(text: string, at: number): number {
  let end = at;
  while (end < text.length) {
    const sign = String.fromCodePoint(text.codePointAt(end) as number);
    if (!WORD.test(sign)) break;
    end += sign.length;
  }
  return end;
}

/** The quoted text that begins at `at`, and where it ends; undefined for a quote that is never closed. */
function quotedAt(text: string, at: number): { readonly text: string; readonly end: number } | undefined {
  const quote = text[at];
  let inner = "";
  for (let next = at + 1; next < text.length; next += 1) {
    if (text[next] === quote) return { text: inner, end: next + 1 };
    if (text[next] === "\\" && quote !== "`") next += 1;
    inner += text[next] ?? "";
  }
  return undefined;
}

function tokensOf(text: string): readonly Token[] {
  const tokens: Token[] = [];
  /** The quotes one of which was never closed, so none behind it is either, and the rest is not searched again. */
  const unclosed = new Set<string>();
  let blank = false;
  for (let at = 0; at < text.length;) {
    const sign = text[at] as string;
    if (BLANK.test(sign)) {
      at += 1;
      blank = true;
      continue;
    }
    if (sign === "#") {
      const end = text.indexOf("\n", at);
      at = end === -1 ? text.length : end + 1;
      blank = true;
      continue;
    }
    if ("\"'`".includes(sign) && !unclosed.has(sign)) {
      const quoted = quotedAt(text, at);
      if (quoted !== undefined) {
        tokens.push({ raw: text.slice(at, quoted.end), text: quoted.text, quoted: true, blank });
        at = quoted.end;
        blank = false;
        continue;
      }
      unclosed.add(sign);
    }
    const word = wordEnd(text, at);
    const end = word > at ? word : at + String.fromCodePoint(text.codePointAt(at) as number).length;
    const raw = text.slice(at, end);
    tokens.push({ raw, text: raw, quoted: false, blank });
    at = end;
    blank = false;
  }
  return tokens;
}

/** The pipes that answer a line for each line they read, or several of its time. */
const KEEPS = new Set([
  ...["filter", "where", "fields", "keep", "delete", "del", "rm", "drop", "copy", "cp", "rename", "mv"],
  ...["extract", "extract_regexp", "format", "math", "eval", "pack_json", "pack_logfmt"],
  ...["unpack_json", "unpack_logfmt", "unpack_words", "replace", "replace_regexp", "collapse_nums", "decolorize"],
  ...["drop_empty_fields", "len", "hash", "json_array_len", "json_array_concat", "coalesce"],
  ...["set_stream_fields", "split", "unroll"],
]);

const isSign = ({ quoted, raw }: Token, signs: string): boolean => !quoted && signs.includes(raw);
const isOpening = (token: Token): boolean => isSign(token, "([{");
const isClosing = (token: Token): boolean => isSign(token, ")]}");

/** What the server reads as false in an option. */
const FALSE = /^(?:0|f|false)$/i;

/** Whether the option at `at` of `tokens` is `name`, and switched on. */
const switchesOn = (tokens: readonly Token[], at: number, name: string): boolean =>
  tokens[at]?.text === name && tokens[at + 1]?.raw === "=" && !FALSE.test(tokens[at + 2]?.text ?? "");

/** The filter in front, the tokens of each pipe behind it, and whether a pipe stands inside of brackets. */
function partsOf(tokens: readonly Token[]) {
  const parts: Token[][] = [[]];
  let depth = 0;
  let holdsQuery = false;
  for (const token of tokens) {
    if (isOpening(token)) depth += 1;
    else if (isClosing(token)) depth -= 1;
    if (depth === 0 && isSign(token, "|")) parts.push([]);
    else parts.at(-1)?.push(token);
    holdsQuery ||= depth !== 0 && isSign(token, "|");
  }
  return { parts, holdsQuery };
}

/** The tokens of the options that stand in front of a filter, none where it has none. */
function optionsOf(filter: readonly Token[]): readonly Token[] {
  const [name, ...rest] = filter;
  if (name?.raw.toLowerCase() !== "options" || rest[0]?.raw !== "(") return [];
  let depth = 0;
  const end = rest.findIndex((token) => {
    if (isOpening(token)) depth += 1;
    else if (isClosing(token)) depth -= 1;
    return depth === 0;
  });
  return rest.slice(0, end);
}

/** Whether `name` is `_time`, or ends in a `*` and begins as `_time` does. */
const isTime = (name: string): boolean => name === TIME || (name.endsWith("*") && TIME.startsWith(name.slice(0, -1)));

/** Whether a list of names keeps `_time`, which a name that only holds it, such as `request_time`, does not. */
function keepsTime(tokens: readonly Token[]): boolean {
  const names = [""];
  for (const token of tokens) {
    if (isSign(token, ",")) names.push("");
    else names[names.length - 1] += token.text;
  }
  return names.some(isTime);
}

/** Whether a name among `tokens` may be `_time`, or the beginning of names that a `*` stands behind can be. */
function touchesTime(tokens: readonly Token[]): boolean {
  return tokens.some((token, at) => {
    const [before, next] = [tokens[at - 1], tokens[at + 1]];
    if (next?.raw === "*" && !next.blank && (token.quoted || WORD.test(token.raw))) return TIME.startsWith(token.text);
    if (token.raw === "*") return before === undefined || before.raw === "," || before.raw === "(" || token.blank;
    return token.text.includes(TIME) || isTime(token.text);
  });
}

/** An escape that can stand for any sign, so a name that holds one may be `_time` too. */
const NUMBERED = /\\[xuU0-7]/;
const hidesName = ({ quoted, raw }: Token): boolean => quoted && NUMBERED.test(raw);

/** Whether the fields an `unpack_` pipe takes out of a line may put another `_time` in the place of its own. */
function unpacksTime(rest: readonly Token[]): boolean {
  const texts = rest.map(({ text }) => text);
  const at = texts.indexOf("result_prefix");
  const prefix = at === -1 ? "" : (texts[at + 1] ?? "");
  const namesFields = rest.some(({ raw }, place) => raw.toLowerCase() === "fields" && rest[place + 1]?.raw === "(");
  return !texts.includes("keep_original_fields") && TIME.startsWith(prefix) && !namesFields;
}

/** The name of `pipe` where it does not keep each line and its time, and undefined where it does. */
function rowsByPipe(pipe: readonly Token[]): string | undefined {
  const [first, second] = pipe;
  if (first === undefined) return "empty";
  const name = first.raw.toLowerCase();
  const isFilter = first.quoted || isSign(first, "({!-") || second?.raw === ":";
  if (!KEEPS.has(name)) return isFilter ? undefined : name;
  if (name === "filter" || name === "where") return undefined;
  const rest = pipe.slice(1);
  if (name === "fields" || name === "keep") return keepsTime(rest) ? undefined : name;
  // Such a value is another one each time the line is read, so a page could not tell that it was read before.
  if ((name === "math" || name === "eval") && rest.some(({ raw }) => /^(?:now|rand)$/i.test(raw))) return name;
  const unpacks = name === "unpack_json" || name === "unpack_logfmt";
  return touchesTime(rest) || rest.some(hidesName) || (unpacks && unpacksTime(rest)) ? name : undefined;
}

export function readQuery(query: string): Reading {
  const tokens = tokensOf(query);
  const { parts, holdsQuery } = partsOf(tokens);
  const [filter = [], ...pipes] = parts;
  const options = optionsOf(filter);
  const shiftsTime = options.some(({ text }) => text === "time_offset");
  const ignoresRange = options.some((_, at) => switchesOn(options, at, "ignore_global_time_filter"));
  return {
    // Where the times of lines are moved, a page cannot go on at the time of its last one on every version.
    rowsBy: ignoresRange
      ? "ignore_global_time_filter"
      : shiftsTime
        ? "time_offset"
        : pipes.map(rowsByPipe).find((name): name is string => name !== undefined),
    empty: tokens.length === 0,
    namesTime: tokens.some(({ text }) => text === TIME),
    allowsPartial: tokens.some((_, at) => switchesOn(tokens, at, "allow_partial_response")),
    shiftsTime,
    ignoresRange,
    holdsQuery,
    hasPipes: pipes.length > 0,
  };
}
