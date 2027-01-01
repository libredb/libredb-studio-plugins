/**
 * The editor's text: one command line, in the words of the `pyiceberg` command where it has them, so that its lines can
 * be pasted. The table is closed. A command, an option or a form that is not in it is refused before anything is sent,
 * and one of the `pyiceberg` command that is left out on purpose is told why.
 */
import { exceedsUtf8Bytes, readShellCommand, type ShellWord } from "@libredb/provider-sdk/console";
import { NAME_FORM, partsOf } from "./names";

interface CommandRow {
  /** The option of a command, which takes a value. */
  readonly option?: string;
  readonly form: string;
}

const row = (form: string, option?: string): CommandRow =>
  Object.freeze({ form, ...(option === undefined ? {} : { option }) });

export const ICEBERG_COMMANDS = Object.freeze({
  list: row("list [<namespace>]"),
  "list-views": row("list-views <namespace>"),
  describe: row("describe [--entity any|namespace|table|view] <name>", "entity"),
  schema: row("schema [--id <number>] <table>", "id"),
  spec: row("spec <table>"),
  "list-refs": row("list-refs [--type branch|tag] <table>", "type"),
  snapshots: row("snapshots <table>"),
  history: row("history <table>"),
  "properties get": row("properties get table|namespace|view <name> [<property>]"),
});

type CommandName = keyof typeof ICEBERG_COMMANDS;
export type Entity = "namespace" | "table" | "view";
export type RefType = "branch" | "tag";

/** A name as it was written: one part or more, and for a table or a view two or more. */
export type Parts = readonly string[];

export type EditorCommand =
  | { readonly name: "list"; readonly of?: Parts }
  | { readonly name: "list-views"; readonly of: Parts }
  | { readonly name: "describe"; readonly of: Parts; readonly entity: Entity | "any" }
  /** `id` is the number of a schema as its digits, absent for the current one. */
  | { readonly name: "schema"; readonly of: Parts; readonly id?: string }
  | { readonly name: "spec" | "snapshots" | "history"; readonly of: Parts }
  | { readonly name: "list-refs"; readonly of: Parts; readonly type?: RefType }
  | { readonly name: "properties get"; readonly of: Parts; readonly entity: Entity; readonly property?: string };

const MAX_KIB = 64;
const NAMES = Object.keys(ICEBERG_COMMANDS);
const TAKES = `It takes ${NAMES.slice(0, -1).join(", ")} and ${NAMES.at(-1)}.`;
const ENTITIES: readonly string[] = ["table", "namespace", "view"] satisfies readonly Entity[];
const REF_TYPES: readonly string[] = ["branch", "tag"] satisfies readonly RefType[];
/** The largest number of a schema, which the format holds in 32 bits. */
const MAX_ID = 2_147_483_647;

/** The same reason for each of `names`. */
const each = (names: readonly string[], reason: (name: string) => string): Readonly<Record<string, string>> =>
  Object.fromEntries(names.map((name) => [name, reason(name)]));

/** The commands that are left out, each with its reason. */
const LEFT_OUT: Readonly<Record<string, string>> = Object.freeze({
  ...each(
    ["create", "drop", "rename", "expire-snapshots", "properties set", "properties remove"],
    (word) => `${word} writes, and this editor only reads.`,
  ),
  files: "files reads the data's own files. Use a package that reads Iceberg tables, such as Trino or DuckDB.",
  ...each(["location", "uuid"], () => "describe shows it."),
  version: "version is not offered.",
});

const QUERY_WORDS: ReadonlySet<string> = new Set(["SELECT", "SHOW", "WITH", "DESC", "INSERT", "UPDATE", "DELETE"]);
const NO_QUERY = "This editor reads the metadata of a catalog and no rows. Write list, or describe shop.orders.";

/** The options of the `pyiceberg` command that the connection holds. */
const OF_CONNECTION: ReadonlySet<string> = new Set([
  "catalog",
  "uri",
  "credential",
  "warehouse",
  "output",
  "ugi",
  "verbose",
]);
const QUOTED_WHOLE = `A name with a quote in it stands between single quotes as a whole, as in '"a.b".orders'.`;
const WITH_NAMESPACE = "Write the namespace too, as in shop.orders.";

/** A refusal on its way out of the reader. */
class Refused extends Error {}

function refuse(sentence: string): never {
  throw new Refused(sentence);
}

/** The name and the value of a word written as an option, or undefined where it is none. */
function optionOf({ text, quoted }: ShellWord) {
  const [, name, value] = (quoted ? null : /^--([^=]+)(?:=([\s\S]*))?$/.exec(text)) ?? [];
  return name === undefined ? undefined : { name, value };
}

const refuseOption = (name: string, form: string): never =>
  refuse(
    OF_CONNECTION.has(name)
      ? `The connection holds the address and the sign-in. Leave out --${name}.`
      : `Write ${form}.`,
  );

interface Written {
  /** The value of the command's option. */
  readonly value: string | undefined;
  readonly words: readonly string[];
}

/** An option stands before the name or behind it, and `--` ends them, so that a name may begin with a hyphen. */
function writtenIn(command: CommandName, rest: readonly ShellWord[]): Written {
  const { option, form } = ICEBERG_COMMANDS[command];
  const words: string[] = [];
  let value: string | undefined;
  for (let at = 0; at < rest.length; at += 1) {
    const word = rest[at] as ShellWord;
    if (!word.quoted && word.text === "--") {
      words.push(...rest.slice(at + 1).map(({ text }) => text));
      break;
    }
    const written = optionOf(word);
    if (written === undefined) {
      words.push(word.text);
      continue;
    }
    if (written.name !== option) refuseOption(written.name, form);
    if (value !== undefined) refuse(`${command} takes --${option} once.`);
    if (written.value === undefined) at += 1;
    value = written.value ?? rest[at]?.text ?? refuse(`--${option} needs a value.`);
  }
  return { value, words };
}

const nameIn = (word: string): Parts => partsOf(word) ?? refuse(NAME_FORM);

function tableIn(word: string): Parts {
  const parts = nameIn(word);
  return parts.length === 1 ? refuse(WITH_NAMESPACE) : parts;
}

function readPropertiesGet(words: readonly string[], form: string): EditorCommand {
  const [entity = "", name, property, ...more] = words;
  if (!ENTITIES.includes(entity) || name === undefined || more.length > 0) return refuse(`Write ${form}.`);
  return {
    name: "properties get",
    entity: entity as Entity,
    of: entity === "namespace" ? nameIn(name) : tableIn(name),
    ...(property === undefined ? {} : { property }),
  };
}

function readWords(name: CommandName, { value, words }: Written): EditorCommand {
  const { form } = ICEBERG_COMMANDS[name];
  if (name === "properties get") return readPropertiesGet(words, form);
  const [word, ...more] = words;
  if (more.length > 0) return refuse(`Write ${form}.`);
  if (word === undefined) return name === "list" ? { name } : refuse(`Write ${form}.`);
  switch (name) {
    case "list":
    case "list-views":
      return { name, of: nameIn(word) };
    case "describe": {
      const entity = value ?? "any";
      if (entity !== "any" && !ENTITIES.includes(entity)) refuse("--entity takes any, namespace, table or view.");
      const isTable = entity === "table" || entity === "view";
      return { name, entity: entity as Entity | "any", of: isTable ? tableIn(word) : nameIn(word) };
    }
    case "schema": {
      if (value === undefined) return { name, of: tableIn(word) };
      if (!/^\d{1,10}$/.test(value) || Number(value) > MAX_ID) refuse(`--id takes a number from 0 to ${MAX_ID}.`);
      return { name, of: tableIn(word), id: String(Number(value)) };
    }
    case "list-refs":
      if (value === undefined) return { name, of: tableIn(word) };
      if (!REF_TYPES.includes(value)) refuse("--type takes branch or tag.");
      return { name, of: tableIn(word), type: value as RefType };
    case "spec":
    case "snapshots":
    case "history":
      return { name, of: tableIn(word) };
  }
}

/**
 * Whether a word with a quote or an escape in it is one quoted text from its first character to its last. A shell takes
 * the quotes of `"a.b".orders` away, and the name would then have three parts without a word about it.
 */
function isQuotedWhole(lines: readonly string[], { line, column, endLine, endColumn }: ShellWord): boolean {
  if (line !== endLine) return false;
  const source = (lines[line - 1] as string).slice(column, endColumn);
  return /^'(?:[^']|'\\'')*'$/.test(source) || /^"(?:[^"\\]|\\.)*"$/.test(source);
}

function read(text: string): EditorCommand {
  if (exceedsUtf8Bytes(text, MAX_KIB * 1_024)) refuse(`The command is larger than ${MAX_KIB} KiB.`);
  const reading = readShellCommand(text);
  if (!reading.ok) return refuse(reading.refusal.message);
  const written = reading.words[0]?.text === "pyiceberg" ? reading.words.slice(1) : reading.words;
  const [first, second] = written;
  if (first === undefined) return refuse(`Write one command. ${TAKES}`);
  const option = optionOf(first);
  if (option !== undefined) return refuseOption(option.name, "the command first");
  if (QUERY_WORDS.has(first.text.toUpperCase())) return refuse(NO_QUERY);
  const isPair = first.text === "properties" && second !== undefined;
  const name = isPair ? `properties ${second.text}` : first.text;
  if (Object.hasOwn(LEFT_OUT, name)) return refuse(LEFT_OUT[name] as string);
  if (name === "properties") return refuse(`Write ${ICEBERG_COMMANDS["properties get"].form}.`);
  if (!Object.hasOwn(ICEBERG_COMMANDS, name)) return refuse(`This is no command of this editor. ${TAKES}`);
  const rest = written.slice(isPair ? 2 : 1);
  const lines = text.split(/\r\n|\r|\n/);
  if (rest.some((word) => word.quoted && !isQuotedWhole(lines, word))) return refuse(QUOTED_WHOLE);
  return readWords(name as CommandName, writtenIn(name as CommandName, rest));
}

/** The command `text` holds, or why it holds none that can be sent. */
export function readCommand(text: string): EditorCommand | { readonly refusal: string } {
  try {
    return read(text);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return { refusal: error.message };
  }
}
