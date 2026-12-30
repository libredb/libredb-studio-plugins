/**
 * What the text of a definition is shown without. The server hides the passwords it knows of, and writes the settings
 * of an external stream as they were given. So of these only the ones that are known to hold no secret are shown, and
 * in every text the user and the password in front of a URL's host are not.
 */
import { TimeplusError } from "./errors";
import type { Kind } from "./objects";
import { isMark, type Token, tokensOf } from "./statement";

const HIDDEN = "'[HIDDEN]'";
const CANNOT_READ = "This definition may hold a password in a form this package cannot read, so it is not shown.";

/** A definition whose secrets cannot be told from the rest of it. */
export class UnreadableError extends TimeplusError {
  constructor() {
    super("query", CANNOT_READ);
  }
}

/** The settings of an external stream whose values are shown. */
const SHOWN: ReadonlySet<string> = new Set([
  "brokers",
  "data_format",
  "database",
  "db",
  "format_schema",
  "hosts",
  "log_dir",
  "log_files",
  "mode",
  "one_message_per_row",
  "read_function_name",
  "row_delimiter",
  "sasl_mechanism",
  "secure",
  "security_protocol",
  "stream",
  "table",
  "timestamp_regex",
  "topic",
  "type",
  "write_function_name",
]);

const isWord = (token: Token | undefined, word: string): boolean =>
  token?.kind === "word" && token.value.toUpperCase() === word;

/** The part of a text that is hidden. */
type Range = readonly [from: number, to: number];

/** The values of the last list of settings that are not known to hold no secret. */
function hiddenSettings(tokens: readonly Token[]): readonly Range[] {
  let depth = 0;
  let at = -1;
  for (const [index, token] of tokens.entries()) {
    if (isMark(token, "(")) depth += 1;
    else if (isMark(token, ")")) depth -= 1;
    else if (depth === 0 && isWord(token, "SETTINGS")) at = index + 1;
  }
  if (at === -1) throw new UnreadableError();
  const ranges: Range[] = [];
  for (;;) {
    const [name, equals, value] = tokens.slice(at, at + 3);
    if (name === undefined || (name.kind !== "word" && name.kind !== "name") || !isMark(equals, "=")) break;
    if (value === undefined || value.kind === "mark" || value.kind === "name") break;
    at += 3;
    // A number may have a fraction. A text is one token.
    while (value.kind === "word" && isMark(tokens[at], ".") && tokens[at + 1]?.kind === "word") at += 2;
    if (!SHOWN.has(name.value)) ranges.push([value.at, tokens[at - 1]!.end]);
    if (tokens[at] === undefined) return ranges;
    if (isWord(tokens[at], "COMMENT") && tokens[at + 1]?.kind === "text" && tokens[at + 2] === undefined) return ranges;
    if (!isMark(tokens[at], ",")) break;
    at += 1;
  }
  throw new UnreadableError();
}

/** The words that a dictionary's source has a password or a header's value behind, and a remote function its key. */
const CREDENTIALS = ["PASSWORD", "VALUE", "AUTH_KEY"] as const;

const hiddenCredentials = (tokens: readonly Token[]): readonly Range[] =>
  tokens.flatMap((token, at): readonly Range[] => {
    const next = tokens[at + 1];
    return CREDENTIALS.some((word) => isWord(token, word)) && next?.kind === "text" ? [[next.at, next.end]] : [];
  });

/** The kinds whose definition may hold a secret the server writes as it was given. */
const HOLDS_SECRETS: ReadonlySet<Kind> = new Set(["external_stream", "dictionary", "function"]);

/** An unbroken piece of a text or of code: a quote ends it, unless it is doubled or behind a backslash. */
const PIECE = /(?:[^'"`\\\n]|\\[^\n]|''|""|``)+/g;
/** The same without a blank in it. */
const SOLID_PIECE = /(?:[^\s'"`\\]|\\[^\n]|''|""|``)+/g;
/** The user of an address without a scheme, up to the `:` behind it: `user:password@host`, as in a list of brokers. */
const BARE_USER = /(?:^|[\s,;=('"`])([^\s'"`,;:@/(=\\]*:)(?!\/\/)/;
/** The name of a parameter of an address, and a value. */
const PARAMETER = /[?&;#]([^\s'"`=&?#;]+)=/g;
const VALUE = /(?:[^\s'"`&#\\]|\\[^\n]|''|""|``)+/y;
const NAMES_SECRET = /key|token|secret|passw|pass$|pwd|^pw$|sig|auth|credential|bearer|jwt|^code$/i;

/** A parameter's name without its `%` forms, or as it is where these are none. */
function plainName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** From the first `://` of a piece to its last `@`. */
function withoutUserInfo(piece: string): string {
  const [from, to] = [piece.indexOf("://"), piece.lastIndexOf("@")];
  return from === -1 || to < from ? piece : `${piece.slice(0, from)}://[HIDDEN]${piece.slice(to)}`;
}

/** From the first user of a piece to its last `@`, where a password stands between them. */
function withoutBareUserInfo(piece: string): string {
  const [found, to] = [BARE_USER.exec(piece), piece.lastIndexOf("@")];
  if (found === null) return piece;
  const end = found.index + found[0].length;
  return to <= end ? piece : `${piece.slice(0, end - found[1]!.length)}[HIDDEN]${piece.slice(to)}`;
}

/** A parameter that is shown may have one behind it that is not, so each name is looked at. */
function withoutParameters(text: string): string {
  let shown = "";
  let from = 0;
  PARAMETER.lastIndex = 0;
  for (let found = PARAMETER.exec(text); found !== null; found = PARAMETER.exec(text)) {
    if (!NAMES_SECRET.test(plainName(found[1]!))) continue;
    VALUE.lastIndex = PARAMETER.lastIndex;
    if (!VALUE.test(text)) continue;
    shown += `${text.slice(from, PARAMETER.lastIndex)}[HIDDEN]`;
    from = VALUE.lastIndex;
    PARAMETER.lastIndex = from;
  }
  return shown + text.slice(from);
}

/** `text` without what an address in it signs in with: a user and a password, and each parameter named as a secret. */
export const withoutAddressSecrets = (text: string): string =>
  withoutParameters(text.replaceAll(PIECE, withoutUserInfo).replaceAll(SOLID_PIECE, withoutBareUserInfo));

/** The text of a definition as it is shown, and whether anything of it is hidden. */
export function shownDefinition(text: string, kind: Kind): { readonly text: string; readonly hides: boolean } {
  const tokens = HOLDS_SECRETS.has(kind) ? [...tokensOf(text)] : [];
  const ranges = kind === "external_stream" ? hiddenSettings(tokens) : hiddenCredentials(tokens);
  let shown = "";
  let from = 0;
  for (const [start, end] of ranges) {
    shown += text.slice(from, start) + HIDDEN;
    from = end;
  }
  shown = withoutAddressSecrets(shown + text.slice(from));
  // The server may have hidden something itself.
  return { text: shown, hides: shown !== text || text.includes("[HIDDEN]") };
}
