/**
 * The tokens of a SPARQL text, as every server the package was measured with reads them. Servers differ in where a
 * comment, a string or an address ends, and a text that two of them would read differently is refused here with the
 * way to write it, so that what the gate reads (gate.ts) is what any of them runs.
 *
 * Each sign is read once, whatever the text, so the time grows with the length alone: strings are read by hand, since
 * a pattern over a string of many megabytes needs as much memory again, and a run of a name's signs with no colon
 * behind it is not read again from each of its letters (`bareEnd`).
 */
import { refusedBeforeSend } from "./errors";
import { shownToken } from "./shown";

export type TokenKind = "iri" | "name" | "blank" | "word" | "variable" | "language" | "number" | "string" | "sign";

export interface Token {
  readonly kind: TokenKind;
  /** The token as it stands in the text. */
  readonly text: string;
  /** What an address holds, its escapes undone; of a name its prefix, without the colon. */
  readonly value: string;
  /** What stands behind the colon of a name, its escapes undone. */
  readonly local: string;
}

const HEX = "[0-9A-Fa-f]";
/** An escape of a character by its number, which the standard has anywhere in a text. */
const CODE = `\\\\u${HEX}{4}|\\\\U${HEX}{8}`;
/** The first character of a name, and any behind it but a dot, as the standard lists them. */
const FIRST = `[A-Za-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF\\u200C\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}]|${CODE}`;
const LATER = `(?:${FIRST}|[-_0-9\\u00B7\\u0300-\\u036F\\u203F\\u2040])`;
/** A character behind a prefix that stands for itself only with a backslash, or as a percent sign and two digits. */
const QUOTED = `%${HEX}{2}|\\\\[_~.!$&'()*+,;=/?#@%-]`;

const sticky = (source: string): RegExp => new RegExp(source, "uy");
/** A run of a name's signs, which is a prefix where a colon stands behind it. */
const RUN = sticky(`(?:${FIRST})(?:\\.*${LATER})*`);
const LOCAL = sticky(`:(?:(?:${FIRST}|[_0-9:]|${QUOTED})(?:\\.*(?:${LATER}|:|${QUOTED}))*)?`);
const BLANK_NODE = sticky(`_:(?:${FIRST}|[_0-9])(?:\\.*${LATER})*`);
const IRI = sticky("<[^\\u0000-\\u0020<>]*>");
const PATTERNS: readonly (readonly [TokenKind, RegExp])[] = [
  ["word", sticky("[A-Za-z_][A-Za-z0-9_]*")],
  ["variable", sticky(`[?$](?:${FIRST}|[_0-9])(?:${FIRST}|[_0-9\\u00B7\\u0300-\\u036F\\u203F\\u2040])*`)],
  ["language", sticky("@[A-Za-z]+(?:-[A-Za-z0-9]+)*")],
  ["number", sticky("(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?")],
  ["sign", sticky("[(){}\\[\\].,;=!<>|&+\\-*/^~?]")],
];

/** Those the standard has no use for and a server may end a line or a text at. */
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const LONE_RETURN = /\r(?!\n)/;
/** An escape of a plain character, which one server undoes before it reads a text and another behind it. */
const PLAIN_ESCAPE = new RegExp(`\\\\u00[0-7]${HEX}|\\\\U000000[0-7]${HEX}`);
/** An address holds none of these. A backslash is refused apart (IRI_ESCAPE), whatever stands behind it. */
const NOT_IN_IRI = /["{}|^`]/;

const CONTROL_SAID = "The text holds a control character. Write it as an escape inside a string, such as \\t.";
const RETURN_SAID = "The text holds a carriage return without a line feed. Write line feeds.";
const OPEN_STRING = "A string has no closing quote.";
/** For two hyphens and a name behind a language tag, which SPARQL 1.1 reads as signs and a name of their own. */
const DIRECTION_SAID = "A language tag ends in --ltr or --rtl, or has a blank behind it.";
/** For a `<` that one reader takes for a comparison and another for the beginning of an address. */
export const TIGHT_LESS = "Write a blank behind <, or the whole address with its scheme.";
/**
 * For a backslash inside an address. One reader undoes an escape there and another reads no backslash in an address at
 * all, so it takes the `<` for a comparison and what follows for its own tokens. The text is refused on either reading.
 */
const IRI_ESCAPE =
  "An address between < and > holds a backslash, which not every server reads there. Write the character itself.";

const escapeSaid = (escape: string): string => `Write the character itself in place of the escape ${escape}.`;

const ESCAPE = new RegExp(`\\\\u(${HEX}{4})|\\\\U(${HEX}{8})|\\\\(.)`, "gu");

/** `text` with its escapes undone. */
function plain(text: string): string {
  if (!text.includes("\\")) return text;
  return text.replace(ESCAPE, (escape, short?: string, long?: string, sign?: string) => {
    if (sign !== undefined) return sign;
    const code = Number.parseInt(short ?? long ?? "", 16);
    if (code > 0x10_ff_ff || (code >= 0xd8_00 && code <= 0xdf_ff)) throw refusedBeforeSend(escapeSaid(escape));
    return String.fromCodePoint(code);
  });
}

/** Where the string that begins at `from` ends. A short one ends in its line. */
function endOfString(text: string, from: number): number {
  const quote = text[from] as string;
  const isLong = text.startsWith(quote.repeat(3), from);
  const closing = isLong ? quote.repeat(3) : quote;
  for (let at = from + closing.length; at < text.length; at += 1) {
    const sign = text[at];
    if (sign === "\\") {
      at += 1;
      if (!isLong && (text[at] === "\n" || text[at] === "\r")) break;
    } else if (sign === quote && text.startsWith(closing, at)) return at + closing.length;
    else if (!isLong && (sign === "\n" || sign === "\r")) break;
  }
  throw refusedBeforeSend(OPEN_STRING);
}

/** The tokens of `text` in their order, without its blanks and comments. */
export function tokensOf(text: string): readonly Token[] {
  if (CONTROL.test(text)) throw refusedBeforeSend(CONTROL_SAID);
  if (LONE_RETURN.test(text)) throw refusedBeforeSend(RETURN_SAID);
  const escape = PLAIN_ESCAPE.exec(text)?.[0];
  if (escape !== undefined) throw refusedBeforeSend(escapeSaid(escape));

  const tokens: Token[] = [];
  let at = 0;
  /** Where the run of a name's signs ends that no colon stands behind: no name begins inside of it. */
  let bareEnd = 0;
  const matched = (pattern: RegExp, from = at): string | undefined => {
    pattern.lastIndex = from;
    return pattern.exec(text)?.[0];
  };
  const put = (kind: TokenKind, length: number, value = "", local = ""): void => {
    tokens.push({ kind, text: text.slice(at, at + length), value, local });
    at += length;
  };
  /** Whether an address or a sign that begins with `<` stands here, and then its token is put. */
  const putsLess = (): void => {
    // One reader takes `<<a#>` for `<` and an address, and another for `<<`, a name and a comment.
    if (text[at + 1] === "<") {
      if (matched(IRI, at + 1) !== undefined) throw refusedBeforeSend(TIGHT_LESS);
      return put("sign", 2);
    }
    const iri = matched(IRI);
    if (iri === undefined) return put("sign", 1);
    const held = iri.slice(1, -1);
    if (held.includes("\\")) throw refusedBeforeSend(IRI_ESCAPE);
    if (NOT_IN_IRI.test(held)) throw refusedBeforeSend(TIGHT_LESS);
    return put("iri", iri.length, plain(held));
  };
  /** The length of the direction of a text, as in "abc"@en--ltr of SPARQL 1.2, where one stands at `from`. */
  const directionAt = (from: number): number => {
    const name = text.startsWith("--", from) ? matched(RUN, from + 2) : undefined;
    if (name === undefined) return 0;
    const isWhole = (name === "ltr" || name === "rtl") && text[from + 2 + name.length] !== ":";
    if (!isWhole) throw refusedBeforeSend(DIRECTION_SAID);
    return 2 + name.length;
  };
  /** Whether a name with a prefix stands here, and then its token is put. */
  const putsName = (): boolean => {
    if (at < bareEnd) return false;
    const prefix = matched(RUN) ?? "";
    const behind = at + prefix.length;
    if (text[behind] !== ":") {
      bareEnd = behind;
      return false;
    }
    const local = matched(LOCAL, behind) as string;
    put("name", prefix.length + local.length, plain(prefix), plain(local.slice(1)));
    return true;
  };

  while (at < text.length) {
    const sign = text[at] as string;
    if (sign === " " || sign === "\t" || sign === "\n" || sign === "\r") at += 1;
    else if (sign === "#") {
      const end = text.indexOf("\n", at);
      at = end === -1 ? text.length : end;
    } else if (sign === "<") putsLess();
    else if (sign === '"' || sign === "'") put("string", endOfString(text, at) - at);
    else {
      const blankNode = matched(BLANK_NODE);
      if (blankNode !== undefined) put("blank", blankNode.length);
      else if (!putsName()) {
        let found: string | undefined;
        for (const [kind, pattern] of PATTERNS) {
          found = matched(pattern);
          if (found === undefined) continue;
          put(kind, found.length + (kind === "language" ? directionAt(at + found.length) : 0));
          break;
        }
        if (found === undefined) {
          const other = String.fromCodePoint(text.codePointAt(at) as number);
          throw refusedBeforeSend(`The text holds ${shownToken(other)}, which no SPARQL query has there.`);
        }
      }
    }
  }
  return tokens;
}
