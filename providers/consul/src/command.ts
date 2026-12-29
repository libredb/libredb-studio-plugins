/**
 * The editor's text: one command line. The words of `kv` and `catalog` are those of the `consul` command, so that its
 * lines can be pasted, and those of `health` are the names of the HTTP API, which has no command. The run and the
 * confirmation read the text here, so what asks first is what runs.
 *
 * The table is closed. A command, a flag or a form that is not in it is refused before anything is sent, and one of
 * the `consul` command that is left out on purpose is told why.
 */
import { exceedsUtf8Bytes, readShellCommand, type ShellWord } from "@libredb/provider-sdk/console";
import { keyRefusal, nameRefusal, prefixRefusal, writtenKeyRefusal } from "./keys";
import type { HealthState } from "./requests";

interface CommandRow {
  /** The flags of a command by their name, each with whether it takes a value. */
  readonly flags: Readonly<Record<string, boolean>>;
  readonly form: string;
  /** What stands behind the flags, as the refusal of another number of words says it. */
  readonly takes: string;
  readonly writes: boolean;
}

const row = (flags: CommandRow["flags"], form: string, takes: string, writes = false): CommandRow =>
  Object.freeze({ flags: Object.freeze(flags), form, takes, writes });

const STALE = { stale: false };
const CHECKED = { cas: false, "modify-index": true };
const NO_WORD = "no word behind its flags";

export const CONSUL_COMMANDS = Object.freeze({
  "kv get": row(
    { recurse: false, keys: false, separator: true, base64: false, detailed: false, ...STALE },
    "kv get [-base64] [-stale] <key>, kv get -recurse [-base64] [-stale] [<prefix>] or kv get -keys [-separator=<text>] [-stale] [<prefix>]",
    "one key",
  ),
  "kv put": row(
    { ...CHECKED, flags: true, base64: false },
    "kv put [-cas -modify-index=<n>] [-flags=<n>] [-base64] <key> <data>",
    "one key and its data, and data with a space in it stands between single quotes",
    true,
  ),
  "kv delete": row(
    { ...CHECKED, recurse: false },
    "kv delete [-cas -modify-index=<n>] <key> or kv delete -recurse <prefix>",
    "one key",
    true,
  ),
  "catalog datacenters": row({}, "catalog datacenters", NO_WORD),
  "catalog nodes": row({ detailed: false, ...STALE }, "catalog nodes [-stale]", NO_WORD),
  "catalog services": row({ tags: false, ...STALE }, "catalog services [-stale]", NO_WORD),
  "health service": row(STALE, "health service [-stale] <name>", "one name"),
  "health checks": row(STALE, "health checks [-stale] <service>", "one name"),
  "health node": row(STALE, "health node [-stale] <name>", "one name"),
  "health state": row(STALE, "health state [-stale] <any, passing, warning or critical>", "one state"),
});

export type CommandName = keyof typeof CONSUL_COMMANDS;

interface Stale {
  readonly stale: boolean;
}

export type Written =
  | ({ readonly name: "kv get"; readonly form: "key"; readonly key: string; readonly base64: boolean } & Stale)
  | ({ readonly name: "kv get"; readonly form: "recurse"; readonly prefix: string; readonly base64: boolean } & Stale)
  | ({
      readonly name: "kv get";
      readonly form: "keys";
      readonly prefix: string;
      /** Absent for whole names. */
      readonly separator?: string;
    } & Stale)
  | {
      readonly name: "kv put";
      readonly key: string;
      readonly value: Buffer;
      /** The digits given, or undefined where the command names no flags. */
      readonly flags?: string;
      readonly index?: string;
    }
  | { readonly name: "kv delete"; readonly form: "key"; readonly key: string; readonly index?: string }
  | { readonly name: "kv delete"; readonly form: "recurse"; readonly prefix: string }
  | { readonly name: "catalog datacenters" }
  | ({ readonly name: "catalog nodes" | "catalog services" } & Stale)
  | ({ readonly name: "health service" | "health checks"; readonly service: string } & Stale)
  | ({ readonly name: "health node"; readonly node: string } & Stale)
  | ({ readonly name: "health state"; readonly state: HealthState } & Stale);

export type EditorCommand = Written & { readonly writes: boolean };

const NAMES = Object.keys(CONSUL_COMMANDS);
const MAX_TEXT = 1_048_576;
/** The most words and characters a shell reads, those within single quotes aside. */
const MAX_MARKS = 10_000;
/** The largest unsigned 64-bit number. */
const MAX_NUMBER = BigInt("18446744073709551615");
const STATES: readonly string[] = ["any", "passing", "warning", "critical"] satisfies readonly HealthState[];

const TAKES = `It takes ${NAMES.slice(0, -1).join(", ")} and ${NAMES.at(-1)}.`;

/** The same reason for each of `names`. */
const each = (names: readonly string[], reason: (name: string) => string): Readonly<Record<string, string>> =>
  Object.fromEntries(names.map((name) => [name, reason(name)]));

/** The flags of the `consul` command that no command here takes, each with its reason. */
const FLAGS_LEFT_OUT: Readonly<Record<string, string>> = Object.freeze({
  ...each(["acquire", "release", "session"], () => "Locks need a session, and Studio opens none."),
  ...each(
    [
      "http-addr",
      "token",
      "token-file",
      "datacenter",
      "ca-file",
      "ca-path",
      "client-cert",
      "client-key",
      "tls-server-name",
    ],
    (flag) => `The connection holds the address, the token and the datacenter. Leave out -${flag}.`,
  ),
  ...each(["namespace", "partition"], () => "Namespaces and partitions are not offered."),
  ...each(
    ["filter", "near", "node-meta", "service", "node"],
    (flag) => `-${flag} is not offered. Filter the rows in the grid, or name the service or the node with health.`,
  ),
});

/** The commands of `consul` that are left out, each with its reason. */
const LEFT_OUT: Readonly<Record<string, string>> = Object.freeze({
  ...each(
    ["lock", "watch", "event", "exec", "monitor"],
    (word) => `${word} runs until it is stopped, or runs a command, and is not offered.`,
  ),
  ...each(
    [
      ...["members", "info", "operator", "acl", "intention", "config", "connect", "peering", "services", "snapshot"],
      ...["keyring", "maint", "join", "leave", "force-leave", "reload", "login", "logout", "debug", "rtt", "tls"],
      ...["troubleshoot", "validate", "version", "agent", "resource"],
    ],
    (word) => `${word} is not offered.`,
  ),
  ...each(
    ["kv export", "kv import"],
    (words) => `${words} is not offered. Use kv get -recurse, or kv put for one key.`,
  ),
});

/** A refusal on its way out of the reader. */
class Refused extends Error {}

function refuse(sentence: string): never {
  throw new Refused(sentence);
}

/** What the reader asks of a name it was handed. */
function held(refusal: string | undefined): void {
  if (refusal !== undefined) refuse(refusal);
}

interface Parts {
  readonly flags: ReadonlyMap<string, string>;
  readonly words: readonly ShellWord[];
}

/** The name and the value of a word written as a flag, or undefined where it is none. */
function flagOf({
  text,
  quoted,
}: ShellWord): { readonly name: string; readonly value: string | undefined } | undefined {
  const [, name = "", value] = (quoted ? null : /^--?([^=-][^=]*)(?:=([\s\S]*))?$/.exec(text)) ?? [];
  return name === "" ? undefined : { name, value };
}

/** Flags stand before the first word that is none, as the `consul` command reads them, and `--` ends them. */
function partsOf(command: CommandName, written: readonly ShellWord[]): Parts {
  const { flags: known, form } = CONSUL_COMMANDS[command];
  const flags = new Map<string, string>();
  for (let at = 0; at < written.length; at += 1) {
    const word = written[at] as ShellWord;
    if (!word.quoted && word.text === "--") return { flags, words: written.slice(at + 1) };
    const flag = flagOf(word);
    if (flag === undefined) return { flags, words: written.slice(at) };
    const { name } = flag;
    let { value } = flag;
    if (!Object.hasOwn(known, name)) {
      return refuse(Object.hasOwn(FLAGS_LEFT_OUT, name) ? (FLAGS_LEFT_OUT[name] as string) : `Write ${form}.`);
    }
    if (flags.has(name)) refuse(`${command} takes -${name} once.`);
    if (known[name] !== true && value !== undefined) refuse(`-${name} takes no value.`);
    if (known[name] === true && value === undefined) {
      at += 1;
      value = written[at]?.text ?? refuse(`-${name} needs a value.`);
    }
    flags.set(name, value ?? "");
  }
  return { flags, words: [] };
}

/** The digits of an unsigned 64-bit number. The `consul` command reads one with a zero in front as octal. */
function numberOf(flag: string, digits: string): string {
  if (/^0\d/.test(digits)) {
    refuse(`-${flag} takes a number without a 0 in front, which the consul command reads otherwise.`);
  }
  const value = /^\d{1,40}$/.test(digits) ? BigInt(digits) : undefined;
  return value === undefined || value > MAX_NUMBER
    ? refuse(`-${flag} takes a number from 0 to ${MAX_NUMBER}.`)
    : digits;
}

/** The index a write is held to, or undefined for none. */
function indexOf(flags: Parts["flags"]): { readonly index?: string } {
  const digits = flags.get("modify-index");
  if (flags.has("cas") !== (digits !== undefined)) refuse("-cas and -modify-index stand together.");
  return digits === undefined ? {} : { index: numberOf("modify-index", digits) };
}

/** The words behind the flags, of which there are `least` to `most`. */
function wordsOf(command: string, takes: string, words: readonly ShellWord[], least: number, most: number): string[] {
  if (words.length < least || words.length > most) refuse(`${command} takes ${takes}. Flags stand before it.`);
  return words.map(({ text }) => text);
}

function readGet({ flags, words }: Parts): Written {
  const [recurse, keys, base64, stale] = ["recurse", "keys", "base64", "stale"].map((name) => flags.has(name)) as [
    boolean,
    boolean,
    boolean,
    boolean,
  ];
  const separator = flags.get("separator");
  if (recurse && keys) refuse("-recurse does not go with -keys.");
  if (keys && base64) refuse("-base64 does not go with -keys, which reads no value.");
  if (!keys && separator !== undefined) refuse("-separator goes with -keys alone.");
  if (!recurse && !keys) {
    const [key = ""] = wordsOf("kv get", "one key", words, 1, 1);
    held(keyRefusal(key));
    return { name: "kv get", form: "key", key, base64, stale };
  }
  const [prefix = ""] = wordsOf(`kv get -${recurse ? "recurse" : "keys"}`, "one prefix at most", words, 0, 1);
  held(prefixRefusal(prefix));
  if (recurse) return { name: "kv get", form: "recurse", prefix, base64, stale };
  const ends = separator ?? "/";
  return { name: "kv get", form: "keys", prefix, stale, ...(ends === "" ? {} : { separator: ends }) };
}

function dataOf(word: ShellWord, base64: boolean, behindEnd: boolean): Buffer {
  const { text } = word;
  if (text === "-") refuse("The data - stands for standard input, which the editor has not. Write the data itself.");
  if (text.startsWith("@")) {
    refuse(
      "Data that begins with @ names a file for the consul command, and Studio reads none. To write such a text, give it with -base64.",
    );
  }
  const flag = behindEnd ? undefined : flagOf(word);
  if (
    flag !== undefined &&
    [CONSUL_COMMANDS["kv put"].flags, FLAGS_LEFT_OUT].some((of) => Object.hasOwn(of, flag.name))
  ) {
    refuse("Flags stand before the key. To store this text, put it between single quotes.");
  }
  if (!base64) return Buffer.from(text, "utf8");
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64") === text ? bytes : refuse("With -base64 the data is base64, with its = at the end.");
}

function readPut({ flags, words }: Parts, behindEnd: boolean): Written {
  if (words.length === 1) refuse("kv put needs the data. Write '' for an empty value.");
  const [key = ""] = wordsOf("kv put", CONSUL_COMMANDS["kv put"].takes, words, 2, 2);
  held(writtenKeyRefusal(key));
  const written = flags.get("flags");
  return {
    name: "kv put",
    key,
    value: dataOf(words[1] as ShellWord, flags.has("base64"), behindEnd),
    ...(written === undefined ? {} : { flags: numberOf("flags", written) }),
    ...indexOf(flags),
  };
}

function readDelete({ flags, words }: Parts): Written {
  if (!flags.has("recurse")) {
    const [key = ""] = wordsOf("kv delete", "one key", words, 1, 1);
    held(keyRefusal(key));
    return { name: "kv delete", form: "key", key, ...indexOf(flags) };
  }
  if (flags.has("cas") || flags.has("modify-index")) refuse("-cas does not go with -recurse.");
  const [prefix = ""] = wordsOf("kv delete -recurse", "one prefix", words, 0, 1);
  if (prefix === "") refuse("Name the prefix whose keys are deleted.");
  if (prefix.startsWith("/")) {
    refuse(
      "The consul command leaves out a / in front of the prefix, and here it would be a part of it. Leave it out.",
    );
  }
  held(keyRefusal(prefix));
  return { name: "kv delete", form: "recurse", prefix };
}

function readWords(name: CommandName, parts: Parts, behindEnd: boolean): Written {
  const stale = parts.flags.has("stale");
  const { takes } = CONSUL_COMMANDS[name];
  if (name === "kv get") return readGet(parts);
  if (name === "kv put") return readPut(parts, behindEnd);
  if (name === "kv delete") return readDelete(parts);
  if (name === "catalog datacenters" || name === "catalog nodes" || name === "catalog services") {
    wordsOf(name, takes, parts.words, 0, 0);
    return name === "catalog datacenters" ? { name } : { name, stale };
  }
  const [word = ""] = wordsOf(name, takes, parts.words, 1, 1);
  if (name === "health state") {
    if (!STATES.includes(word)) refuse(`health state takes ${STATES.slice(0, -1).join(", ")} or ${STATES.at(-1)}.`);
    return { name, state: word as HealthState, stale };
  }
  held(nameRefusal(word));
  return name === "health node" ? { name, node: word, stale } : { name, service: word, stale };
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
 * Whether a quote opens behind the first character of a word, as in `{"a":1}` or `'it's','that's'`. A shell takes such
 * a quote away, so the value stored would be another one than the line shows, without a word about it. Only `'\''`
 * opens one again, which is how a single quote is written within single quotes.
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
  if (isCrowded(text)) {
    refuse("The command has too many words or shell characters. Put the data between single quotes.");
  }
  const reading = readShellCommand(text);
  if (!reading.ok) return refuse(reading.refusal.message);
  const written = reading.words[0]?.text === "consul" ? reading.words.slice(1) : reading.words;
  const [first, second] = written;
  if (first === undefined) return refuse(`Write one command. ${TAKES}`);
  const words = second === undefined ? first.text : `${first.text} ${second.text}`;
  const leftOut = [first.text, words].find((name) => Object.hasOwn(LEFT_OUT, name));
  if (leftOut !== undefined) return refuse(LEFT_OUT[leftOut] as string);
  if (!Object.hasOwn(CONSUL_COMMANDS, words)) return refuse(`This is no command of this editor. ${TAKES}`);
  const rest = written.slice(2);
  const lines = text.split(/\r\n|\r|\n/);
  if (rest.some((word) => word.quoted && opensInside(lines, word))) return refuse(QUOTED_WHOLE);
  const name = words as CommandName;
  const parts = partsOf(name, rest);
  const ended = rest[rest.length - parts.words.length - 1];
  return {
    ...readWords(name, parts, ended !== undefined && !ended.quoted && ended.text === "--"),
    writes: CONSUL_COMMANDS[name].writes,
  };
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
