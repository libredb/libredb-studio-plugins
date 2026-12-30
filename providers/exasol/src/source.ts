/**
 * An object's source as the server keeps it. A table has none: the server states no statement that makes it again.
 *
 * A view may hold an IMPORT with the password of another server in its text, which is not shown.
 */
import {
  applySourceBound,
  type ObjectSourceDocument,
  type ObjectSourceOrigin,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { ExasolError, refusedBeforeSend } from "./errors";
import { nameValue, quotedName } from "./names";
import { placeOf } from "./objects";
import type { Read } from "./reads";
import { type PlacedToken, placedTokensOf, type Token, wordOf } from "./statement";

const NOT_THERE = "The server states no text of it: refresh the tree to see whether it is there.";
const HIDDEN = "-- A password in this text is not shown.\n";

/** What parts two words to the server beside the space the checks of a statement know, all of which refuse it. */
const OTHER_SPACE = /^[\s\u0085\u180E]$/;

function* wordsOf(text: string): Generator<PlacedToken> {
  for (const placed of placedTokensOf(text)) {
    if (placed.token.kind !== "sign" || !OTHER_SPACE.test(placed.token.text)) yield placed;
  }
}

/** `text` with each password an IDENTIFIED BY gives replaced, however the two words are parted. */
export function withoutPasswords(text: string): string {
  let shown = "";
  let from = 0;
  let last: string | undefined;
  let isBehindBy = false;
  for (const { token, start, end } of wordsOf(text)) {
    // One without an end may be a password that the server cut.
    const isPassword = isBehindBy && (token.kind === "literal" || token.kind === "name" || token.kind === "open");
    if (isPassword) {
      shown += `${text.slice(from, start)}'***'`;
      from = end;
    }
    const word = wordOf(token);
    isBehindBy = last === "IDENTIFIED" && word === "BY";
    last = word;
  }
  return from === 0 ? text : `${HIDDEN}${shown}${text.slice(from)}`;
}

const KIND_WORDS: ReadonlySet<string | undefined> = new Set(["VIEW", "FUNCTION", "SCRIPT"]);

/** What a token names, as the server stores it: a word in capitals, a name in quotes as it is. */
const namedBy = (token: Token): string | undefined => (token.kind === "name" ? token.text : wordOf(token));

/** The name behind the last END of `text`, which closes the body of a function and has to be the function's own. */
function closingNameOf(text: string): PlacedToken | undefined {
  let closing: PlacedToken | undefined;
  let isBehindEnd = false;
  for (const placed of wordsOf(text)) {
    if (isBehindEnd && namedBy(placed.token) !== undefined) closing = placed;
    isBehindEnd = wordOf(placed.token) === "END";
    if (isBehindEnd) closing = undefined;
  }
  return closing;
}

/**
 * `text` with the object's schema and name where it states the ones it makes. The server keeps the text as it was
 * written, so it may lack the schema, and after a RENAME it states the name from before, which another object may have.
 */
function withPlace(text: string, schema: string, name: string): string {
  const named: string[] = [];
  let kind: string | undefined;
  let from: number | undefined;
  let to = 0;
  let isPart = true;
  for (const { token, start, end } of wordsOf(text)) {
    if (kind === undefined) {
      const word = wordOf(token);
      if (KIND_WORDS.has(word)) kind = word;
      continue;
    }
    if (isPart ? namedBy(token) === undefined : token.kind !== "sign" || token.text !== ".") break;
    if (isPart) named.push(namedBy(token)!);
    from ??= start;
    to = end;
    isPart = !isPart;
  }
  const written = named.at(-1);
  if (from === undefined || (named.length === 2 && named[0] === schema && written === name)) return text;
  if (named.length === 1 && written === name) return `${text.slice(0, from)}${quotedName(schema)}.${text.slice(from)}`;
  const closing = kind === "FUNCTION" ? closingNameOf(text) : undefined;
  const rest =
    closing === undefined
      ? text.slice(to)
      : `${text.slice(to, closing.start)}${quotedName(name)}${text.slice(closing.end)}`;
  return `${text.slice(0, from)}${quotedName(schema)}.${quotedName(name)}${rest}`;
}

interface Written {
  /** The column that holds the text, and the view of SYS it is in. */
  readonly column: string;
  readonly view: string;
  readonly toSource: (text: string) => string;
  readonly origin: ObjectSourceOrigin;
}

const SOURCES: ReadonlyMap<string, Written> = new Map<string, Written>([
  ["view", { column: "VIEW", view: "EXA_ALL_VIEWS", toSource: withoutPasswords, origin: "stored" }],
  // The server leaves out the first word of the statement a function was made with.
  [
    "function",
    { column: "FUNCTION", view: "EXA_ALL_FUNCTIONS", toSource: (text) => `CREATE ${text}`, origin: "stored" },
  ],
  // The server builds the head of a script anew from what it made of it.
  ["script", { column: "SCRIPT", view: "EXA_ALL_SCRIPTS", toSource: (text) => text, origin: "regenerated" }],
]);

export async function readSource(read: Read, path: readonly string[], kind: string): Promise<ObjectSourceDocument> {
  const written = SOURCES.get(kind);
  if (written === undefined) {
    throw refusedBeforeSend("Exasol keeps the text of views, functions and scripts alone. Nothing was sent.");
  }
  const { column, view, toSource, origin } = written;
  const { schema, name } = placeOf(path);
  const [row] = await read(
    `SELECT ${column}_TEXT FROM SYS.${view} WHERE ${column}_SCHEMA = ${nameValue(schema)} AND ${column}_NAME = ${nameValue(name)}`,
    1,
  );
  const stored = row?.[0];
  if (typeof stored !== "string" || stored === "") throw new ExasolError("query", NOT_THERE);
  const { text, truncated } = applySourceBound(withPlace(toSource(stored), schema, name), SOURCE_CHARACTER_LIMIT);
  const part: ObjectSourcePart = {
    id: "definition",
    label: "Definition",
    text,
    language: "sql",
    form: "complete",
    origin,
    ...(truncated === undefined ? {} : { truncated }),
  };
  return { path, kind, parts: [part] };
}
