/**
 * The editor's text as the package reads it: its tokens outside quotes and comments, the one statement in it, and what
 * is refused of it on every connection before anything is sent.
 *
 * The lexer is the package's own. In this dialect `[` and `]` are the operators "contains" and "follows", which have
 * no partner, while a splitter that reads a bracket as one of a pair takes everything behind it for one statement: a
 * write there would come in the same text as a read, and be confirmed as one. So code behind a `;` is refused here.
 */
import { refusedBeforeSend } from "./errors";

export interface Token {
  readonly kind: "word" | "name" | "string" | "number" | "sign";
  /** A word in capital letters, and anything else as it is written. */
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** How many round brackets are open around it; a bracket itself has the depth outside it. */
  readonly depth: number;
}

export interface Statement {
  /** The text without its closing `;`. */
  readonly text: string;
  /** Empty behind the head of a routine or a trigger, whose body is no SQL. */
  readonly tokens: readonly Token[];
  /** The first word, in capital letters. */
  readonly verb: string;
  /** Whether a name outside quotes holds a letter outside ASCII. */
  readonly foreign: boolean;
}

const NO_STATEMENT = "There is no statement to run. Nothing was sent.";
const NOT_SENT = "Nothing was sent.";
const ONE_ONLY = `InterSystems IRIS takes one statement in a request. Run them one by one, each by selecting it. ${NOT_SENT}`;
const NUL = `The text holds a character of code 0, which no statement can. ${NOT_SENT}`;
const HALF_CHARACTER = `The text holds half of a character, which cannot be sent as it is. ${NOT_SENT}`;
const OPEN_COMMENT = `A comment in the text does not end. ${NOT_SENT}`;
const TWO_WAYS = `A comment that begins with /*/ can be read in two ways. Put a space behind its /*. ${NOT_SENT}`;
const OPEN_QUOTE = `A quote in the text does not end. ${NOT_SENT}`;
const INSTRUCTION = `A comment that begins with /*# is an instruction to the server, which this package does not pass on. Write it without the #. ${NOT_SENT}`;
const OUTSIDE_ASCII = `Outside quotes the text holds a character that InterSystems IRIS reads as another, such as a no-break space or an i without its dot. Type it again, or put the name in double quotes. ${NOT_SENT}`;
const HOST_VARIABLE = `A name behind a colon is a variable of a program, which this package has none of: the server would read it as null. Write the value itself. ${NOT_SENT}`;
const PARAMETER = `A ? stands for a parameter, which this package does not send. Write the value itself. ${NOT_SENT}`;
const BY_ITSELF = `Each run is a request of its own, so this statement would not hold for the next one. ${NOT_SENT}`;

const MAX_TEXT_MIB = 1;
const TEXT_TOO_LARGE = `The text is larger than ${MAX_TEXT_MIB} MiB, the most one run takes. ${NOT_SENT}`;

/** The words that need a second request on the same process, or that change it for others. */
const HELD_BY_A_PROCESS: ReadonlySet<string> = new Set([
  "%INTRANSACTION",
  "CLOSE",
  "COMMIT",
  "DECLARE",
  "FETCH",
  "LOCK",
  "OPEN",
  "ROLLBACK",
  "SAVEPOINT",
  "SET",
  "START",
  "UNLOCK",
  "USE",
]);

const ROUTINES: ReadonlySet<string> = new Set(["PROCEDURE", "FUNCTION", "METHOD", "QUERY", "TRIGGER"]);

/** The groups of `PART` that are tokens, by their place in it. */
const TOKENS = [
  [4, "string"],
  [5, "name"],
  [6, "number"],
  [7, "word"],
] as const;

/** One token or one gap at a time; the last form takes any other character. A doubled quote ends a part and begins the next. */
const PART =
  /([\t-\r ]+)|(--[^\n]*)|(\/\*[\s\S]*?(?:\*\/|$))|('[^']*(?:'|$))|("[^"]*(?:"|$))|(\d+(?:\.\d+)?|\.\d+)|([\p{L}_%$@][\p{L}\p{M}\p{N}_%$@#]*)|(->|[\s\S])/uy;

const ASCII = /^[\x20-\x7e]$/;

/** Whether the server's capital or small letter of `letter` is another one of ASCII. */
function turnsIntoAscii(letter: string): boolean {
  return letter > "\x7f" && /[\x00-\x7f]/.test(letter.toUpperCase() + letter.toLowerCase());
}

/** Whether `tokens` are the head of a routine or a trigger, whose body follows. */
function opensBody(tokens: readonly Token[]): boolean {
  const [first, second, third, fourth] = tokens;
  if (first?.text !== "CREATE") return false;
  const kind = second?.text === "OR" && third?.text === "REPLACE" ? fourth : second;
  return kind?.kind === "word" && ROUTINES.has(kind.text);
}

/** Whether `token` ends a value, so a colon behind it parts a pair of JSON_OBJECT and begins no name. */
function endsValue(token: Token | undefined): boolean {
  return token !== undefined && (token.kind !== "sign" || token.text === ")");
}

/** The places where a pair of JSON_OBJECT may have its colon: its brackets, each with whether the pair had one. */
class Pairs {
  private readonly open: { depth: number; used: boolean }[] = [];

  see(token: Token, before: Token | undefined): void {
    const inner = this.open.at(-1);
    if (token.text === "(" && before?.kind === "word" && before.text === "JSON_OBJECT") {
      this.open.push({ depth: token.depth + 1, used: false });
    } else if (inner !== undefined && token.text === ")" && token.depth === inner.depth - 1) {
      this.open.pop();
    } else if (inner !== undefined && token.text === "," && token.depth === inner.depth) {
      inner.used = false;
    } else if (token.text === ":") {
      if (inner === undefined || inner.used || inner.depth !== token.depth || !endsValue(before)) {
        throw refusedBeforeSend(HOST_VARIABLE);
      }
      inner.used = true;
    }
  }
}

/** The text of a routine or a trigger without the `;` at its end: the server itself refuses code behind the body. */
function wholeBody(text: string, tokens: readonly Token[], foreign: boolean): Statement {
  let end = text.length;
  while (/[\s;]/.test(text.charAt(end - 1))) end--;
  return { text: text.slice(0, end), tokens, verb: "CREATE", foreign };
}

/**
 * The one statement of `text`.
 *
 * @throws {IrisError} `refused-before-send` for a text that is refused on every connection.
 */
export function readStatement(text: string): Statement {
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_MIB * 1_048_576) throw refusedBeforeSend(TEXT_TOO_LARGE);
  if (!text.isWellFormed()) throw refusedBeforeSend(HALF_CHARACTER);
  if (text.includes("\0")) throw refusedBeforeSend(NUL);
  const tokens: Token[] = [];
  const pairs = new Pairs();
  let foreign = false;
  let depth = 0;
  let end: number | undefined;
  PART.lastIndex = 0;
  for (let match = PART.exec(text); match !== null; match = PART.exec(text)) {
    const [part, space, line, block] = match;
    if (space !== undefined || line !== undefined) continue;
    if (block !== undefined) {
      // The server takes the three signs for a whole comment, and what follows them for the statement.
      if (part.startsWith("/*/")) throw refusedBeforeSend(TWO_WAYS);
      if (part.length < 4 || !part.endsWith("*/")) throw refusedBeforeSend(OPEN_COMMENT);
      if (part.startsWith("/*#")) throw refusedBeforeSend(INSTRUCTION);
      continue;
    }
    if (end !== undefined) throw refusedBeforeSend(ONE_ONLY);
    const kind = TOKENS.find(([group]) => match[group] !== undefined)?.[1] ?? "sign";
    if (part === ";") {
      end = match.index;
      continue;
    }
    if ((kind === "string" || kind === "name") && (part.length < 2 || !part.endsWith(part.charAt(0)))) {
      throw refusedBeforeSend(OPEN_QUOTE);
    }
    const before = tokens.at(-1);
    if (before !== undefined && before.kind === kind && before.end === match.index && /^['"]/.test(part)) {
      tokens[tokens.length - 1] = { ...before, text: before.text + part, end: PART.lastIndex };
      continue;
    }
    if (kind === "sign" && part !== "->" && !ASCII.test(part)) throw refusedBeforeSend(OUTSIDE_ASCII);
    if (kind === "word" && /[^\x00-\x7f]/.test(part)) {
      if (Array.from(part).some(turnsIntoAscii)) throw refusedBeforeSend(OUTSIDE_ASCII);
      foreign = true;
    }
    if (part === "?") throw refusedBeforeSend(PARAMETER);
    if (part === ")") depth = Math.max(0, depth - 1);
    const token: Token = {
      kind,
      text: kind === "word" ? part.toUpperCase() : part,
      start: match.index,
      end: PART.lastIndex,
      depth,
    };
    if (part === "(") depth++;
    pairs.see(token, before);
    tokens.push(token);
    if (opensBody(tokens)) return wholeBody(text, tokens, foreign);
  }
  const first = tokens.find((token) => token.text !== "(");
  if (first === undefined) throw refusedBeforeSend(NO_STATEMENT);
  if (first.kind === "word" && HELD_BY_A_PROCESS.has(first.text)) throw refusedBeforeSend(BY_ITSELF);
  return { text: text.slice(0, end), tokens, verb: first.kind === "word" ? first.text : "", foreign };
}

/** The statements that take a comment the server keeps, by which a stop finds them. */
const MARKED: ReadonlySet<string> = new Set(["SELECT", "WITH", "INSERT", "UPDATE", "DELETE", "CALL"]);

export function takesMark({ verb }: Statement): boolean {
  return MARKED.has(verb);
}

/** `text` with the comment `mark` behind it, on a line of its own, since the text may end in a comment. */
export function withMark(text: string, mark: string): string {
  return `${text}\n/*#TAG ${mark} */`;
}
