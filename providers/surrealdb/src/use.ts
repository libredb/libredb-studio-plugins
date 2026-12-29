/**
 * A USE in front of a text: the place its other statements run in. The package names that place in the request's
 * headers and takes the statement out, because a header creates nothing, while a USE creates the database it names
 * where there is none. Its characters become spaces, so every other place in the text stays where it was.
 */
import { refusedBeforeSend } from "./errors";
import { Tokens } from "./gate";
import type { Lexed } from "./lex";
import { headerScope, type Scope, shownName } from "./names";

export interface PlacedText {
  readonly text: string;
  readonly lexed: Lexed;
  /** Where the text runs. */
  readonly scope: Scope;
}

const UNREAD =
  "The USE in front of this text cannot be read. Write its names as plain words or in backticks. Nothing was sent.";

const KINDS: Readonly<Record<string, keyof Scope>> = {
  NS: "namespace",
  NAMESPACE: "namespace",
  DB: "database",
  DATABASE: "database",
};

/** The name a token writes, or nothing where it is none this package reads. */
function nameOf(tokens: Tokens, at: number): string | undefined {
  const written = tokens.written(at);
  if (tokens.kind(at) === "word") return written;
  if (tokens.kind(at) !== "quoted") return undefined;
  const inside = written.slice(1, -1);
  // Of the escapes only these two are the character itself; every other one stands for one no header carries.
  return /^(?:[^\\]|\\[\\`\u27e9])*$/.test(inside) ? inside.replace(/\\(.)/g, "$1") : undefined;
}

/** The place the USE at the first token names, and the token of its semicolon. */
function readUse(tokens: Tokens): { readonly named: Scope; readonly end: number } {
  const named: { namespace?: string; database?: string } = {};
  let at = 1;
  for (; !tokens.isOp(at, ";"); at += 2) {
    const kind = KINDS[tokens.word(at) ?? ""];
    const name = nameOf(tokens, at + 1);
    if (kind === undefined || name === undefined || named[kind] !== undefined) throw refusedBeforeSend(UNREAD);
    named[kind] = name;
  }
  if (at === 1) throw refusedBeforeSend(UNREAD);
  return { named, end: at };
}

/** The failure for a place outside the one the sign-in is held to. */
function outside({ namespace = "", database }: Scope, token: boolean): Error {
  const place =
    database === undefined
      ? `the namespace ${shownName(namespace)}`
      : `the database ${shownName(database)} of ${shownName(namespace)}`;
  return refusedBeforeSend(`This ${token ? "token" : "user"} reads ${place} alone. Nothing was sent.`);
}

const holds = (held: Scope, scope: Scope): boolean =>
  (held.namespace === undefined || held.namespace === scope.namespace) &&
  (held.database === undefined || held.database === scope.database);

/** `text` with the place it runs in: the one its leading USE names, or `from`, the connection's. */
export function placeText(
  text: string,
  lexed: Lexed,
  { from, heldTo, token }: { readonly from: Scope; readonly heldTo: Scope; readonly token: boolean },
): PlacedText {
  const tokens = new Tokens(text, lexed.tokens);
  const semicolon = lexed.tokens.findIndex((_, at) => tokens.isOp(at, ";"));
  const alone = semicolon === -1 || (semicolon === lexed.tokens.length - 1 && lexed.unclear === undefined);
  if (tokens.word(0) !== "USE" || alone) return { text, lexed, scope: from };
  const { named, end } = readUse(tokens);
  // A namespace named alone leaves no database chosen, as the server's own USE does.
  const scope = headerScope(named.namespace === undefined ? { ...from, database: named.database } : named);
  if (!holds(heldTo, scope)) throw outside(heldTo, token);
  const behind = lexed.tokens[end]?.end ?? 0;
  return {
    text: text.slice(0, behind).replace(/[^\n]/g, " ") + text.slice(behind),
    lexed: { ...lexed, tokens: lexed.tokens.slice(end + 1) },
    scope,
  };
}
