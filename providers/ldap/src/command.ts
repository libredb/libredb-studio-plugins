/**
 * The editor's text: one line of `ldapsearch`, in the words of OpenLDAP's tool, so that a line can be pasted. The
 * address and the sign-in are the connection's, and what the tool has for them is refused by its letter alone: the word
 * behind it may be a password.
 *
 * The table is closed. An option, a word or a form that is not in it is refused before anything is sent.
 */
import { exceedsUtf8Bytes, readShellCommand, type ShellWord } from "@libredb/provider-sdk/console";
import { BOUNDS } from "./bounds";
import { NotAName, parseDn } from "./dn";
import { refusedBeforeSend } from "./errors";
import { BY_NAME, closedRefusal, EVERY_ENTRY, type Filter, NotAFilter, readFilter } from "./filter";
import type { Scope } from "./requests";
import { shownSentence } from "./shown";

export interface SearchCommand {
  /** Undefined where the line names none. */
  readonly base: string | undefined;
  readonly scope: Scope;
  readonly filter: Filter;
  readonly attributes: readonly string[];
  /** The most entries the answer may have, undefined for no number. */
  readonly most: number | undefined;
  /** In seconds, undefined where the line names none. */
  readonly seconds: number | undefined;
  readonly showsReferrals: boolean;
}

/** What an option does: it is read, it changes nothing here, or it is refused with a sentence. */
type Meaning = "read" | "ignored" | ((option: string) => string);

interface Option {
  /** Whether the tool takes the next word, or what stands behind the letter, as its value. */
  readonly takes: boolean;
  readonly meaning: Meaning;
}

const CONNECTION = (option: string): string => `The address and the sign-in are the connection's. Take ${option} out.`;
const NOT_HERE = (option: string): string => `ldapsearch takes no ${option} here.`;
const SORT = (): string => "Sort in the grid: the server's order is not changed here. Take -S out.";

const options = (letters: string, takes: boolean, meaning: Meaning): readonly (readonly [string, Option])[] =>
  Array.from(letters, (letter) => [letter, Object.freeze({ takes, meaning })] as const);

export const OPTIONS: ReadonlyMap<string, Option> = new Map([
  ...options("bszl", true, "read"),
  ...options("M", false, "read"),
  ...options("xLvQ", false, "ignored"),
  // Each is without effect for some values alone (`checkIgnored`).
  ...options("aeEoP", true, "ignored"),
  ...options("HhpDwyYURX", true, CONNECTION),
  ...options("WZ", false, CONNECTION),
  ...options("S", true, SORT),
  ...options("TfFOd", true, NOT_HERE),
  ...options("AtcunNIVC", false, NOT_HERE),
]);

const TOOL = "ldapsearch";
const FORM = `Write one line of ${TOOL}, such as: ${TOOL} -b 'ou=people,dc=example,dc=test' '(cn=A*)' cn mail`;
const EMPTY_BASE = "An empty base is the server's own entry. Read it with -s base.";
const ATTRIBUTE =
  /^(?:[*+]|1\.1|@[A-Za-z][A-Za-z0-9-]*|[A-Za-z][A-Za-z0-9-]*(?:;(?:range=[0-9]+-(?:[0-9]+|\*)|[A-Za-z0-9-]+))*)$/;
const NUMBER = /^@?(?:[oO][iI][dD]\.)?[0-9]+(?:\.[0-9]+)+/;
const MOST_ENTRIES = 1_000_000;
const NO_LIMIT: ReadonlySet<string> = new Set(["none", "max", "0"]);

const counted = (value: number): string => value.toLocaleString("en-US");

/** A refusal on its way out of the reader; `at` is the place in the text of `word`, counted from 0. */
class Refused extends Error {
  constructor(
    sentence: string,
    readonly word?: ShellWord,
    readonly at = 0,
  ) {
    super(sentence);
  }
}

function refuse(sentence: string, word?: ShellWord, at?: number): never {
  throw new Refused(sentence, word, at);
}

interface Given {
  readonly value: string;
  readonly word: ShellWord;
  /** Where the value begins in the word. */
  readonly at: number;
}

interface Parts {
  /** What was written for each letter. */
  readonly given: ReadonlyMap<string, Given>;
  readonly words: readonly ShellWord[];
}

/** An option that changes nothing here, which holds for these values of it alone. */
function checkIgnored(letter: string, { value, word }: Given): void {
  if (letter === "P" && value !== "3") refuse("This connection speaks version 3 of LDAP. Take -P out.", word);
  if (letter === "a" && value !== "never") refuse("Aliases are shown as they are, not followed. Take -a out.", word);
  if ((letter === "e" || letter === "E") && !/^!?pr=/.test(value)) {
    refuse(`-${letter} takes pr= alone here, and the answer comes page by page without it.`, word);
  }
  if (letter === "o" && !/^ldif[-_]wrap=/.test(value)) refuse("-o takes ldif-wrap= alone here.", word);
}

/** Options end at the first word that is none, as in the tool, which reads them by getopt's rules. */
function partsOf(written: readonly ShellWord[]): Parts {
  const given = new Map<string, Given>();
  let next = 0;
  while (next < written.length) {
    const word = written[next] as ShellWord;
    const { text } = word;
    if (!text.startsWith("-") || text === "-") break;
    next += 1;
    if (text === "--") break;
    if (text.startsWith("--")) refuse(`${TOOL} takes no option that begins with -- here.`, word);
    for (let at = 1; at < text.length;) {
      const letter = String.fromCodePoint(text.codePointAt(at) as number);
      at += letter.length;
      const option = OPTIONS.get(letter);
      if (option === undefined) refuse(NOT_HERE(`-${letter}`), word);
      const { takes, meaning } = option;
      if (typeof meaning === "function") refuse(meaning(`-${letter}`), word);
      if (!takes) {
        given.set(letter, { value: "", word, at });
        continue;
      }
      const inside = at < text.length;
      const holder = inside ? word : written[next];
      if (holder === undefined) refuse(`-${letter} needs a value.`, word);
      const value: Given = { value: inside ? text.slice(at) : holder.text, word: holder, at: inside ? at : 0 };
      if (meaning === "ignored") checkIgnored(letter, value);
      else if (given.has(letter)) refuse(`-${letter} is written twice.`, word);
      given.set(letter, value);
      if (!inside) next += 1;
      break;
    }
  }
  return { given, words: written.slice(next) };
}

function numberOf(given: Given | undefined, letter: string, most: number, unit: string): number | undefined {
  if (given === undefined || NO_LIMIT.has(given.value)) return undefined;
  const value = /^[0-9]{1,9}$/.test(given.value) ? Number(given.value) : 0;
  if (value < 1 || value > most) refuse(`-${letter} takes 1 to ${counted(most)} ${unit}.`, given.word);
  return value;
}

function baseOf(given: Given | undefined): string | undefined {
  if (given === undefined) return undefined;
  const { value, word, at } = given;
  if (value.trim() === "") return "";
  try {
    parseDn(value);
  } catch (error) {
    if (!(error instanceof NotAName)) throw error;
    return refuse(`-b is no DN at character ${counted(error.at + 1)}. ${error.message}`, word, at + error.at);
  }
  return value;
}

function scopeOf(given: Given | undefined): Scope {
  const value = given?.value ?? "sub";
  if (value === "base" || value === "one" || value === "sub") return value;
  return refuse("-s takes base, one or sub.", given?.word);
}

function filterOf(word: ShellWord | undefined): Filter {
  if (word === undefined) return EVERY_ENTRY;
  try {
    return readFilter(word.text);
  } catch (error) {
    if (!(error instanceof NotAFilter)) throw error;
    return refuse(`The filter cannot be sent, at character ${counted(error.at + 1)}. ${error.message}`, word, error.at);
  }
}

function attributesOf(words: readonly ShellWord[]): readonly string[] {
  const named = new Map<string, string>();
  for (const word of words) {
    const { text } = word;
    if (text.startsWith("-")) refuse("Options stand before the filter.", word);
    if (text !== "1.1" && NUMBER.test(text)) refuse(BY_NAME, word);
    if (!ATTRIBUTE.test(text)) {
      refuse("Behind the filter stand names of attributes, such as cn or cn;lang-tr, or *, + and 1.1.", word);
    }
    const closed = closedRefusal(text);
    if (closed !== undefined) refuse(closed, word);
    if (!named.has(text.toLowerCase())) named.set(text.toLowerCase(), text);
  }
  if (named.size > BOUNDS.columns) refuse(`Name at most ${counted(BOUNDS.columns)} attributes.`);
  return [...named.values()];
}

/** Whether the tool reads `word` as a filter and not as the first attribute. */
const isFilter = ({ text }: ShellWord): boolean => text.startsWith("(") || text.includes("=");

function read(text: string): SearchCommand {
  if (exceedsUtf8Bytes(text, BOUNDS.commandBytes)) refuse("The command is larger than 65,536 bytes.");
  const reading = readShellCommand(text);
  if (!reading.ok) return refuse(reading.refusal.message);
  const [first, ...rest] = reading.words;
  if (first === undefined) return refuse(FORM);
  if (first.text !== TOOL) return refuse(`This editor takes ${TOOL} alone. ${FORM}`, first);
  const { given, words } = partsOf(rest);
  const base = baseOf(given.get("b"));
  const scope = scopeOf(given.get("s"));
  if (base === "" && scope !== "base") refuse(EMPTY_BASE, given.get("b")?.word);
  const [front] = words;
  const filtered = front !== undefined && isFilter(front);
  return {
    base,
    scope,
    filter: filterOf(filtered ? front : undefined),
    attributes: attributesOf(filtered ? words.slice(1) : words),
    most: numberOf(given.get("z"), "z", MOST_ENTRIES, "entries"),
    seconds: numberOf(given.get("l"), "l", BOUNDS.requestMs / 1_000, "seconds"),
    showsReferrals: given.has("M"),
  };
}

/**
 * The place of `word`'s character `at` in `text`, counted from 1, or undefined where quotes or escapes inside of the
 * word move its characters.
 */
function positionOf(text: string, word: ShellWord, at: number): number | undefined {
  let line = 1;
  let start = 0;
  for (; line < word.line; line += 1) {
    const end = /\r\n|\r|\n/g;
    end.lastIndex = start;
    if (end.exec(text) === null) return undefined;
    start = end.lastIndex;
  }
  start += word.column;
  for (const quote of ["", "'", '"']) {
    if (text.startsWith(`${quote}${word.text}${quote}`, start)) return start + quote.length + at + 1;
  }
  return start + 1;
}

/**
 * The search `text` asks for.
 *
 * @throws {LdapError} For a text that holds none that can be sent, before anything is.
 */
export function readCommand(text: string): SearchCommand {
  try {
    return read(text);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    const position = error.word === undefined ? undefined : positionOf(text, error.word, error.at);
    throw refusedBeforeSend(`${shownSentence(error.message)} Nothing was sent.`, position);
  }
}
