/**
 * The editor's text: one command line with one of ten commands, in the words and the order of `zkCli.sh`, so that its
 * lines can be pasted. The run and the confirmation read it here, so what asks first is what runs.
 *
 * The table is closed. A command, a flag or a form that is not in it is refused before anything is sent, and one of
 * `zkCli.sh` that is left out on purpose is told why.
 */
import { exceedsUtf8Bytes, readShellCommand, type ShellWord } from "@libredb/provider-sdk/console";
import { OPEN_ACCESS, readAccessList } from "./acl";
import { pathRefusal } from "./paths";
import type { AccessEntry } from "./records";

interface CommandRow {
  /** The flags of a command, each with whether it takes the next word as its value. */
  readonly flags: Readonly<Record<string, boolean>>;
  /** The flags `zkCli.sh` has for it and this package leaves out, each with its reason. */
  readonly leftOut: Readonly<Record<string, string>>;
  /** The fewest and the most words behind the flags. */
  readonly words: readonly [least: number, most: number];
  readonly form: string;
  readonly writes: boolean;
}

const row = (
  flags: CommandRow["flags"],
  leftOut: CommandRow["leftOut"],
  words: CommandRow["words"],
  form: string,
  writes = false,
): CommandRow =>
  Object.freeze({
    flags: Object.freeze(flags),
    leftOut: Object.freeze(leftOut),
    words: Object.freeze(words),
    form,
    writes,
  });

const VERSION = { "-v": true };
const ROWS = { "-s": false };
const BYTES = { "-b": false };

const WATCHES = "Watches are not offered: a run ends, and nobody would hear the event.";
const EPHEMERAL =
  "An ephemeral node ends with the session that made it, so it would vanish when Studio closes the connection.";
const ONE_LEVEL = "Studio lists one level at a time. Use the Keys panel, or ls for the node below.";
const ONE_LIST = "Studio changes the access list of one node at a time.";
const ENCODED = "A value is shown as text, and as base64 where it is none.";

export const ZOOKEEPER_COMMANDS = Object.freeze({
  ls: row({ ...ROWS, "--data": false }, { "-R": ONE_LEVEL, "-w": WATCHES }, [1, 1], "ls [-s] [--data] <path>"),
  get: row(ROWS, { "-w": WATCHES, "-b": ENCODED, "-x": ENCODED }, [1, 1], "get [-s] <path>"),
  stat: row({}, { "-w": WATCHES }, [1, 1], "stat <path>"),
  getAcl: row(ROWS, {}, [1, 1], "getAcl [-s] <path>"),
  getAllChildrenNumber: row({}, {}, [1, 1], "getAllChildrenNumber <path>"),
  whoami: row({}, {}, [0, 0], "whoami"),
  create: row(
    { "-s": false, "-c": false, "-t": true, ...BYTES },
    { "-e": EPHEMERAL },
    [1, 3],
    "create [-s] [-c] [-t <ms>] [-b] <path> [<data>] [<acl>]",
    true,
  ),
  set: row({ ...ROWS, ...VERSION, ...BYTES }, {}, [2, 2], "set [-s] [-v <version>] [-b] <path> <data>", true),
  delete: row(VERSION, {}, [1, 1], "delete [-v <version>] <path>", true),
  setAcl: row({ ...ROWS, ...VERSION }, { "-R": ONE_LIST }, [2, 2], "setAcl [-s] [-v <version>] <path> <acl>", true),
});

export type CommandName = keyof typeof ZOOKEEPER_COMMANDS;

type Written =
  | { readonly name: "ls"; readonly path: string; readonly withData: boolean }
  | { readonly name: "get" | "stat" | "getAcl" | "getAllChildrenNumber"; readonly path: string }
  | { readonly name: "whoami" }
  | {
      readonly name: "create";
      readonly path: string;
      /** Null where no data is given, which is not an empty value. */
      readonly data: Buffer | null;
      readonly access: readonly AccessEntry[];
      /** Whether the list is the package's, since none was given. */
      readonly openToAll: boolean;
      readonly sequential: boolean;
      readonly container: boolean;
      readonly ttlMs: number | undefined;
    }
  /** A version of -1 is any. */
  | { readonly name: "set"; readonly path: string; readonly data: Buffer; readonly version: number }
  | { readonly name: "delete"; readonly path: string; readonly version: number }
  | {
      readonly name: "setAcl";
      readonly path: string;
      readonly access: readonly AccessEntry[];
      readonly version: number;
    };

export type EditorCommand = Written & { readonly writes: boolean };

const NAMES = Object.keys(ZOOKEEPER_COMMANDS);
const MAX_TEXT = 1_048_576;
/** The most words and characters a shell reads, those within single quotes aside. */
const MAX_MARKS = 10_000;
const MAX_VERSION = 2_147_483_647;
const MAX_TTL = 1_099_511_627_775;
const ANY_VERSION = -1;

const TAKES = `It takes ${NAMES.slice(0, -1).join(", ")} and ${NAMES.at(-1)}.`;
const ONE_NODE = "Studio deletes one node at a time, and only one without children.";
const HOLDS = "The connection holds the server and the sign-in.";

/** The commands of `zkCli.sh` that are left out, each with its reason. */
const LEFT_OUT: Readonly<Record<string, string>> = Object.freeze({
  addWatch: WATCHES,
  removewatches: WATCHES,
  printwatches: WATCHES,
  deleteall: ONE_NODE,
  rmr: ONE_NODE,
  getEphemerals:
    "It lists the ephemeral nodes of the asking session, and Studio's makes none. The column ephemeralOwner of ls shows them.",
  addauth: HOLDS,
  connect: HOLDS,
  close: HOLDS,
  quit: HOLDS,
  exit: HOLDS,
  config: "Read the ensemble with get /zookeeper/config.",
  ...Object.fromEntries(
    ["reconfig", "setquota", "delquota", "listquota", "sync", "history", "redo", "version"].map((name) => [
      name,
      `${name} is not offered.`,
    ]),
  ),
});

/** A refusal on its way out of the reader. */
class Refused extends Error {}

function refuse(sentence: string): never {
  throw new Refused(sentence);
}

interface Parts {
  readonly flags: ReadonlyMap<string, string>;
  readonly words: readonly string[];
}

/** The flags a word joins, as "-es" does, and none where a letter of it is no flag of the command. */
function joined(word: string, flags: Readonly<Record<string, unknown>>): readonly string[] {
  const each = Array.from(word.slice(1), (letter) => `-${letter}`);
  return each.every((flag) => Object.hasOwn(flags, flag)) ? each : [];
}

/**
 * Flags stand before the path, and a word behind it is data. `zkCli.sh` takes its flags there as well, also joined, as
 * in "-es" and "-t5000", and stores no word that is written like one. So such a word is refused in that place unless
 * it is quoted: read as data it would make another node than the one asked for. The sentence leaves the word out, since
 * it may be a value.
 */
function partsOf(name: CommandName, written: readonly ShellWord[]): Parts {
  const { flags: known, leftOut, words: range, form } = ZOOKEEPER_COMMANDS[name];
  const flags = new Map<string, string>();
  let at = 0;
  for (; at < written.length; at += 1) {
    const { text, quoted } = written[at] as ShellWord;
    if (quoted || !text.startsWith("-")) break;
    if (Object.hasOwn(leftOut, text)) refuse(leftOut[text] as string);
    if (!Object.hasOwn(known, text)) refuse(`Write ${form}.`);
    if (flags.has(text)) refuse(`${name} takes ${text} once.`);
    if (known[text] === true) at += 1;
    if (at >= written.length) refuse(`${text} needs a value.`);
    flags.set(text, known[text] === true ? (written[at] as ShellWord).text : "");
  }
  const words = written.slice(at).map(({ text }) => text);
  const late = written.slice(at + 1).filter(({ text, quoted }) => !quoted && /^-[-A-Za-z]/.test(text));
  const unwanted = late
    .flatMap(({ text }) => joined(text, { ...known, ...leftOut }))
    .find((flag) => Object.hasOwn(leftOut, flag));
  if (unwanted !== undefined) refuse(leftOut[unwanted] as string);
  if (words.length < range[0] || words.length > range[1]) refuse(`Write ${form}. Flags stand before the path.`);
  if (late.length > 0) {
    refuse(
      "A word behind the path is written as a flag, and flags stand before the path. A value meant as data stands between single quotes.",
    );
  }
  return { flags, words };
}

function whole(digits: string, least: number, most: number, sentence: string): number {
  const value = /^\d{1,13}$/.test(digits) ? Number(digits) : -1;
  return value >= least && value <= most ? value : refuse(sentence);
}

function versionOf(flags: Parts["flags"]): number {
  const written = flags.get("-v");
  return written === undefined
    ? ANY_VERSION
    : whole(written, 0, MAX_VERSION, "-v takes a version from 0 to 2147483647. Without it any version is meant.");
}

function dataOf(flags: Parts["flags"], word: string): Buffer {
  if (!flags.has("-b")) return Buffer.from(word, "utf8");
  const bytes = Buffer.from(word, "base64");
  return bytes.toString("base64") === word ? bytes : refuse("With -b the data is base64, with its = at the end.");
}

function accessOf(word: string): readonly AccessEntry[] {
  const list = readAccessList(word);
  return typeof list === "string" ? refuse(list) : list;
}

function readCreate({ flags, words: [path = "", data, list] }: Parts): Written {
  const [sequential, container, ttl] = [flags.has("-s"), flags.has("-c"), flags.get("-t")];
  if (container && (sequential || ttl !== undefined)) refuse("-c does not go with -s or -t.");
  if (data === undefined && flags.has("-b")) refuse("-b needs data behind the path.");
  return {
    name: "create",
    path,
    data: data === undefined ? null : dataOf(flags, data),
    access: list === undefined ? OPEN_ACCESS : accessOf(list),
    openToAll: list === undefined,
    sequential,
    container,
    ttlMs: ttl === undefined ? undefined : whole(ttl, 1, MAX_TTL, "-t takes 1 to 1099511627775 milliseconds."),
  };
}

function readWords(name: CommandName, parts: Parts): Written {
  const { flags, words } = parts;
  const [path = "", second = ""] = words;
  const wrong = name === "whoami" ? undefined : pathRefusal(path);
  if (wrong !== undefined) refuse(wrong);
  switch (name) {
    case "ls":
      return { name, path, withData: flags.has("--data") };
    case "whoami":
      return { name };
    case "create":
      return readCreate(parts);
    case "set":
      return { name, path, version: versionOf(flags), data: dataOf(flags, second) };
    case "delete":
      return { name, path, version: versionOf(flags) };
    case "setAcl":
      return { name, path, version: versionOf(flags), access: accessOf(second) };
    default:
      return { name, path };
  }
}

/** Whether no word goes on behind the place `at`: the text begins there, or a space stands there. */
const blankAt = (text: string, at: number): boolean => at < 0 || /\s/.test(text[at] as string);

/**
 * Whether `text` has more than `MAX_MARKS` of the characters that end a word or that a shell reads. The reader makes
 * a word or a refusal of each, many times its own size, so they are counted before it reads.
 */
function isCrowded(text: string): boolean {
  let quote = "";
  let marks = 0;
  for (let at = 0; at < text.length && marks <= MAX_MARKS; at += 1) {
    const character = text[at] as string;
    if (quote === "'") {
      if (character === "'") quote = "";
    } else if (character === "\\") at += 1;
    else if (character === "$" || character === "`") marks += 1;
    else if (quote === '"') {
      if (character === '"') quote = "";
    } else if (character === "'" || character === '"') quote = character;
    else if (character === "#" && blankAt(text, at - 1)) {
      // A comment goes on to the end of its line, and a quote in it opens nothing.
      const end = text.indexOf("\n", at);
      at = end === -1 ? text.length : end - 1;
    } else if (/[;&|<>()]/.test(character) || (/\s/.test(character) && !blankAt(text, at - 1))) marks += 1;
  }
  return marks > MAX_MARKS;
}

const QUOTED_WHOLE = `A word with a quote in it stands between single quotes as a whole, for example '{"a":1}'.`;

/**
 * Whether a quote opens behind the first character of a word, as in `{"a":1}` or `'it's','that's'`. `zkCli.sh` keeps
 * such a quote or ends the word there, and a shell takes it away, so a pasted line would store another value, or name
 * another node, without a word about it. A backslash is taken away by both.
 *
 * Only `'\''` opens one again, which is how a single quote is written within single quotes, also by this package. It is
 * read as a shell reads it: `zkCli.sh` ends the word at the first of its quotes.
 */
function opensInside(lines: readonly string[], { line, column, endLine, endColumn }: ShellWord): boolean {
  const within = lines.slice(line - 1, endLine);
  within.push((within.pop() as string).slice(0, endColumn));
  const source = within.join("\n");
  let quote = "";
  /** Where the last quote closed. */
  let closed = -1;
  for (let at = column; at < source.length; at += 1) {
    const character = source[at] as string;
    if (character === "\\" && quote !== "'") at += 1;
    else if (quote !== "") {
      if (character === quote) {
        quote = "";
        closed = at;
      }
    } else if (character === "'" || character === '"') {
      const goesOn = character === "'" && closed === at - 3 && source.slice(closed, at) === "'\\'";
      if (at > column && !goesOn) return true;
      quote = character;
    }
  }
  return false;
}

function read(text: string): EditorCommand {
  if (exceedsUtf8Bytes(text, MAX_TEXT)) refuse("The command is larger than 1 MiB.");
  if (isCrowded(text))
    refuse("The command has too many words or shell characters. Put the data between single quotes.");
  const reading = readShellCommand(text);
  if (!reading.ok) return refuse(reading.refusal.message);
  const [first, ...rest] = reading.words;
  if (first === undefined) return refuse(`Write one command. ${TAKES}`);
  const name = first.text;
  if (/(?:^|\/)zkCli\.(?:sh|cmd)$/.test(name)) {
    return refuse("Write the command alone, without zkCli.sh and -server: the connection names the server.");
  }
  if (Object.hasOwn(LEFT_OUT, name)) return refuse(LEFT_OUT[name] as string);
  if (!Object.hasOwn(ZOOKEEPER_COMMANDS, name)) return refuse(`This is no command of this editor. ${TAKES}`);
  const lines = text.split(/\r\n|\r|\n/);
  if (rest.some((word) => word.quoted && opensInside(lines, word))) return refuse(QUOTED_WHOLE);
  const known = name as CommandName;
  return { ...readWords(known, partsOf(known, rest)), writes: ZOOKEEPER_COMMANDS[known].writes };
}

/** The command `text` holds, or why it holds none that can be sent. */
export function readCommand(text: string): EditorCommand | { readonly refusal: string } {
  try {
    return read(text);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return { refusal: `${error.message} Nothing was sent.` };
  }
}
