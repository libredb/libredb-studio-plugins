/**
 * What an answer that is a refusal becomes. Ignite says what was wrong in a status, a code of SQL and a sentence, and
 * the sentence holds the whole statement, or values of it. So the package says it in words of its own, with the name the
 * server says is missing, and quotes of the server's text only what stands outside of every quote and bracket.
 */
import { AnswerError, IgniteError, type IgniteErrorKind, type StopWord } from "./errors";
import { spanAt } from "./grammar";
import { serverText } from "./server-text";
import { shownSentence } from "./shown";
import type { ServerFailure } from "./transport";

/** The longest text of the server a sentence quotes, and the longest name. */
const MAX_QUOTED = 2_000;
const MAX_NAME = 200;
/** The longest one looked through for the password, which takes many times its size in memory. */
const MAX_READ_KIB = 64;

const STATUS = Object.freeze({ tooManyCursors: 1010, cursorGone: 1011, mayNot: 1012, signIn: 2000 });

export const CLUSTER_INACTIVE =
  "The cluster is not active, and no statement runs until it is: control.sh --set-state ACTIVE.";
const SIGN_IN_REFUSED = "The server refused the user name or the password.";
const SIGN_IN_WANTED = "This server asks for a user and a password.";
const ENDED = "Somebody ended the statement on the server.";
const CANNOT_READ = "The server cannot read this statement";
const NOT_ACCEPTED = "The server does not accept this statement.";
const BY_ZERO = "The statement divides by zero.";
const LETTER_CASE = "Names are compared with their letter case: PUBLIC, not public.";
const IN_CAPITALS = "A name without quotes is read in capitals.";

export function schemaMissing(name: string): string {
  return shownSentence(`The schema ${name.slice(0, MAX_NAME)} does not exist. ${LETTER_CASE}`);
}

/** Whether the server refused because its cluster is not active, in which state it takes connections all the same. */
export function isInactive(error: unknown): boolean {
  return error instanceof AnswerError && error.message === CLUSTER_INACTIVE;
}

/** What the package needs to know of the request a refusal answers. */
export interface Asked {
  readonly sql: string;
  readonly schema: string | undefined;
  readonly secretForms: readonly string[];
}

interface Rule {
  readonly says: RegExp;
  readonly sentence: string;
  readonly kind?: IgniteErrorKind;
  /** The sentence ends with the place the server stopped at, and there is no more to say. */
  readonly placed?: true;
  /** The sentence is all there is to say, or what the server says behind it is the statement itself. */
  readonly alone?: true;
  readonly stopWord?: StopWord;
}

const KIND_OF_NAME = "(Table|View|Column|Function|Schema|Sequence|Index|Object|User)";
/** The forms in which the server names what is missing or there already: H2's, then Calcite's, then those of its DDL. */
const NAMED: readonly RegExp[] = [
  new RegExp(`\\b${KIND_OF_NAME} "((?:[^"]|"")*)" (not found|already exists)`),
  new RegExp(`\\b${KIND_OF_NAME} '([^']*)' (not found|already exists)`),
  new RegExp(`\\b${KIND_OF_NAME} (?:doesn't|does not) exist: ()(\\S.*)`),
  new RegExp(`\\b${KIND_OF_NAME} (already exists): (\\S.*)`),
  /\bUnknown target (column) '([^']*)'()/,
  /\bNo match found for (function) signature ([^\s(]+)()/,
];

/** The forms in which the server names the column a value does not fit, each with that name in one place and no value. */
const UNFIT: readonly (readonly [form: RegExp, told: (column: string) => string])[] = [
  [/^22004: Null value is not allowed for column '([^']*)'$/, (column) => `The column ${column} takes no NULL.`],
  [
    /^23000: Value for a column '([^']*)' is too long\. Maximum length: \d+, actual length: \d+$/,
    (column) => `A value is too long for the column ${column}.`,
  ],
  [
    /^23000: Value for a column '([^']*)' is out of range\. Maximum (?:precision|scale): \d+, actual (?:precision|scale): \d+$/,
    (column) => `A value has more digits than the column ${column} takes.`,
  ],
  [
    /^42000: Failed to validate query\. From line \d+, column \d+ to line \d+, column \d+: Column '([^']*)' has no default value and does not allow NULLs$/,
    (column) => `The column ${column} takes no NULL, and has no value of its own.`,
  ],
];

/** The first rule that fits is taken, so one that fits a longer text stands before one that fits a part of it. */
const RULES: readonly Rule[] = [
  {
    says: /The query was cancelled while|^57014\b/,
    sentence: ENDED,
    kind: "cancelled",
    alone: true,
    stopWord: "killed",
  },
  {
    says: /doesn't support cancellation/,
    sentence: "The server does not stop this statement.",
    alone: true,
    stopWord: "not-stoppable",
  },
  { says: /cluster is inactive/, sentence: CLUSTER_INACTIVE, kind: "connection", alone: true },
  {
    says: /read-only mode/i,
    sentence: "The cluster is in read-only mode, so the server refuses writes.",
    kind: "permission",
    alone: true,
  },
  {
    says: /not allowed for user/,
    sentence: "This user may not manage users of the server.",
    kind: "permission",
    alone: true,
  },
  { says: /Division by zero|\/ by zero/, sentence: BY_ZERO, alone: true },
  {
    says: /Data conversion error/,
    sentence: "A value cannot be converted to the type the statement needs.",
    alone: true,
  },
  { says: /Column count does not match/, sentence: "The numbers of columns do not match.", alone: true },
  { says: /Multiple statements/, sentence: "The server takes one statement at a time.", alone: true },
  {
    says: /Unsupported (?:statement|expression|query):/,
    sentence: "The server does not support this statement.",
    alone: true,
  },
  {
    says: /Query engines? not/,
    sentence: "The hint in this statement names an SQL engine the server is not configured with.",
    alone: true,
  },
  { says: /Syntax error|Incorrect syntax|Encountered|Lexical error/, sentence: CANNOT_READ, placed: true },
  { says: /Failed to validate query|Failed to parse query|Failed to parse SQL/, sentence: NOT_ACCEPTED },
  { says: /timed out/, sentence: "The time the server allows the statement was over." },
];

/** The words in the statement's own texts, which no sentence repeats. */
function valuesOf(sql: string): ReadonlySet<string> {
  const words = new Set<string>();
  for (let at = 0; at < sql.length;) {
    const span = spanAt(sql, at);
    if (span?.kind === "string") {
      for (const [word] of sql.slice(at, span.end).matchAll(/[\p{L}\p{N}_]+/gu)) words.add(word.toLowerCase());
    }
    at = span === null ? at + 1 : span.end;
  }
  return words;
}

/** The server's words without the statement, and with every quote and bracket of them emptied. */
function wordsOf(message: string, { sql, secretForms }: Asked): string | undefined {
  const said = message.split(/; SQL statement:|Was expecting one of:/, 1)[0]!;
  if (said.length > MAX_READ_KIB * 1_024) return undefined;
  const read = serverText(said, secretForms);
  if (read !== said) return read;
  const values = valuesOf(sql);
  const emptied = said
    .replace(/^[0-9A-Z]{5}: /, "")
    .replace(/"[^]*"|"[^]*$/, "...")
    .replace(/\[[^]*\]|\[[^]*$/, "...")
    .replace(/(?<!\p{L})'[^]*'|(?<!\p{L})'[^]*$/u, "...")
    .replace(/\bCharacter \S+ is\b/, "A character is")
    .replace(/[\p{L}\p{N}_]+/gu, (word) => (values.has(word.toLowerCase()) ? "..." : word))
    .trim();
  return emptied.slice(0, MAX_QUOTED);
}

/**
 * Where the server says it stopped: one engine counts lines and columns, the other marks the place in its own copy of
 * the statement, which has capitals for small letters and blanks for comments.
 */
function placeOf(message: string, sql: string): string {
  const [, line, column] = /\bline (\d{1,9}), column (\d{1,9})/.exec(message) ?? [];
  if (line !== undefined) return ` (line ${line}, column ${column})`;
  const copied = /in SQL statement "([^]*?)\[\*\]/.exec(message)?.[1]?.replaceAll('""', '"');
  if (copied === undefined || copied.length > sql.length) return "";
  for (let at = 0; at < copied.length; at += 1) {
    if (copied[at] !== " " && copied[at] !== sql[at]!.toUpperCase() && copied[at] !== sql[at]) return "";
  }
  const lines = sql.slice(0, copied.length).split("\n");
  return ` (line ${lines.length}, column ${lines.at(-1)!.length + 1})`;
}

/** The sentence on the column a value does not fit, or on a name the server says is missing or there already. */
function onName(message: string, { sql, secretForms }: Pick<Asked, "sql" | "secretForms">): string | undefined {
  const head = message.slice(0, MAX_READ_KIB * 1_024);
  for (const [form, told] of UNFIT) {
    const [, column] = form.exec(head.trimEnd()) ?? [];
    if (column !== undefined) return told(serverText(column, secretForms).slice(0, MAX_NAME));
  }
  for (const form of NAMED) {
    const [, kind, first, second] = form.exec(head) ?? [];
    if (kind === undefined) continue;
    // One engine says only that a word of a path is not there, which may be the schema or the table.
    const inSchema = head.includes("' not found within '");
    const thing = kind !== "Object" ? kind.toLowerCase() : inSchema ? "table" : "table or schema";
    const exists = first === "already exists" || second === "already exists";
    const listed = first === "" || first === "already exists";
    const whole = (listed ? second! : first!).replaceAll('""', '"');
    const name = serverText(whole, secretForms).slice(0, MAX_NAME);
    const place = placeOf(head, sql);
    if (exists) return `The ${thing} ${name} exists already.`;
    if (name === "$LiteralChain") return `Two texts stand side by side with nothing between them${place}.`;
    if (thing === "function") return `The server has no function ${name} for these arguments${place}.`;
    return `The ${thing} ${name} does not exist${place}.${/schema|table/.test(thing) ? ` ${IN_CAPITALS}` : ""}`;
  }
  return undefined;
}

/** The failure of a statement, or of another request of a connection that is signed in. */
export function refusalOf({ status, message }: ServerFailure, asked: Asked): AnswerError {
  const code =
    /\[(\d{5})-\d{1,4}\]\s*$/.exec(message.slice(-40))?.[1] ?? /^([0-9A-Z]{5}): /.exec(message)?.[1] ?? String(status);
  const told = (kind: IgniteErrorKind, sentence: string, stopWord?: StopWord): AnswerError =>
    new AnswerError(kind, shownSentence(sentence), code, stopWord, /^(?:42|0A)[0-9A-Z]{3}: /.test(message));
  const head = message.slice(0, MAX_READ_KIB * 1_024);
  if (status === STATUS.cursorGone) return told("query", "The server closed this result. Run the statement again.");
  if (/Failed to set schema/.test(head)) return told("query", schemaMissing(asked.schema ?? "PUBLIC"));
  // Only the server's own words decide, never the statement or the value it repeats among them.
  const own = head.split("; SQL statement:", 1)[0]!.replace(/(Unsupported (?:statement|expression|query):)[^]*$/, "$1");
  const named = /Syntax error|Unsupported/.test(own) ? undefined : onName(own, asked);
  if (named !== undefined) return told("query", named);
  const bare = own.replace(/"[^]*"|"[^]*$/, "...");
  const rule = RULES.find(({ says }) => says.test(bare));
  const kind = rule?.kind ?? KINDS.get(status) ?? "query";
  if (rule?.placed === true) return told(kind, `${rule.sentence}${placeOf(own, asked.sql)}.`);
  const words = rule?.alone === true ? undefined : wordsOf(message, asked);
  const sentence = `${rule?.sentence ?? "The server refused it."}${words === undefined || words === "" ? "" : ` The server said: ${words}`}`;
  return told(kind, sentence, rule?.stopWord);
}

const KINDS: ReadonlyMap<number, IgniteErrorKind> = new Map([
  // A node that is not ready, and more results open than it takes.
  [10, "connection"],
  [11, "connection"],
  [STATUS.tooManyCursors, "connection"],
  [STATUS.mayNot, "permission"],
]);

/** The failure of the first message, by the version of the protocol the server states with it. */
export function signInRefusalOf(
  { status, message }: ServerFailure,
  {
    version,
    spoken,
    user,
    secretForms,
  }: {
    readonly version: string;
    readonly spoken: string;
    readonly user: string | undefined;
    readonly secretForms: readonly string[];
  },
): IgniteError {
  if (status === STATUS.signIn) {
    return new AnswerError("authentication", user === undefined ? SIGN_IN_WANTED : SIGN_IN_REFUSED, String(status));
  }
  if (version !== spoken && version !== "0.0.0") {
    return new AnswerError(
      "connection",
      `This server speaks version ${version} of the client protocol and this package ${spoken}, which Apache Ignite has since 2.9.`,
      String(status),
    );
  }
  const { message: sentence } = refusalOf({ status, message }, { sql: "", schema: undefined, secretForms });
  return new AnswerError("connection", sentence, String(status));
}
