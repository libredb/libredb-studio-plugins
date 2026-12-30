/**
 * SOQL's text as tokens. The rules are narrower than Salesforce's own need be: what this walk cannot read with
 * certainty is refused (gate.ts), so no text is sent that Salesforce could take apart in another way.
 *
 * Everything that starts with a digit is one run, and a value only where the whole run has the form of one: a reader
 * that ended the number at its last digit would let `LIMIT 1FOR VIEW` pass as a limit and a name.
 */

export interface Token {
  readonly kind: "word" | "value" | "text" | "sign";
  /** As it stands in the statement, a text with its quotes. */
  readonly text: string;
  readonly at: number;
}

/** Why a text is no list of tokens, and where. */
export interface Unread {
  readonly fault: "string" | "escape" | "comment" | "value" | "star" | "double-quote" | "character";
  readonly at: number;
}

const SPACE = /[ \t\n\r]+/y;
const WORD = /[A-Za-z_][A-Za-z0-9_]*/y;
const RUN = /[0-9][0-9A-Za-z_.:+-]*/y;
/** The characters of a string up to its end, an escape or what no string may hold. */
const PLAIN = /[^'\\]+/y;
const ESCAPE = /\\(?:[nNrRtTbBfF"'\\_%]|u[0-9A-Fa-f]{4})/y;
const COMMENT = /\/\/|--|\/\*/y;
const TIME = "[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:?[0-9]{2})?";
const VALUE = new RegExp(
  `^(?:[0-9]+(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T${TIME})?|${TIME})$`,
);
const SIGNS = "(),.=<>!:+-;";

/** The end of `pattern`'s match at `at`, or `at` where it matches nothing there. */
function past(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : at;
}

/** Index just past the string whose quote stands at `start`, or why it has no end. */
function pastString(text: string, start: number): number | Unread {
  let at = start + 1;
  while (at < text.length) {
    at = past(PLAIN, text, at);
    if (text[at] === "'") return at + 1;
    if (at === text.length) break;
    const next = past(ESCAPE, text, at);
    if (next === at) return { fault: "escape", at };
    at = next;
  }
  return { fault: "string", at: start };
}

/** What a character that begins no token is. */
function faultOf(character: string): Unread["fault"] {
  if (character === "*") return "star";
  return character === '"' ? "double-quote" : "character";
}

export function lex(text: string): readonly Token[] | Unread {
  const tokens: Token[] = [];
  let at = past(SPACE, text, 0);
  while (at < text.length) {
    const from = at;
    const first = text[from] as string;
    if (first === "'") {
      const end = pastString(text, from);
      if (typeof end !== "number") return end;
      at = end;
      tokens.push({ kind: "text", text: text.slice(from, at), at: from });
    } else if (past(COMMENT, text, from) > from) {
      return { fault: "comment", at: from };
    } else if ((at = past(WORD, text, from)) > from) {
      tokens.push({ kind: "word", text: text.slice(from, at), at: from });
    } else if ((at = past(RUN, text, from)) > from) {
      const run = text.slice(from, at);
      if (!VALUE.test(run)) return { fault: "value", at: from };
      tokens.push({ kind: "value", text: run, at: from });
    } else if (SIGNS.includes(first)) {
      at = from + 1;
      tokens.push({ kind: "sign", text: first, at: from });
    } else return { fault: faultOf(first), at: from };
    at = past(SPACE, text, at);
  }
  return tokens;
}

/** Whether `token` stands right behind the `.` of a path, so that it is a part of a name whatever word it is. */
export function isInPath(tokens: readonly Token[], index: number): boolean {
  const [name, dot, token] = [tokens[index - 2], tokens[index - 1], tokens[index]];
  if (name?.kind !== "word" || dot?.text !== "." || token === undefined) return false;
  return name.at + name.text.length === dot.at && dot.at + 1 === token.at;
}
