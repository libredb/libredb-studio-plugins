/**
 * The editor's text: one command with one of eight names, in the words of the hbase shell, so that its lines can be
 * pasted. The run and the confirmation read it here, so what asks first is what runs.
 *
 * The table is closed. A command or an option that is not in it is refused before anything is sent, and one of the
 * shell that is left out on purpose is told why. No refusal repeats a word of the text, which may be a value.
 */
import { exceedsUtf8Bytes } from "@libredb/provider-sdk/console";
import { behindPrefix, plainText } from "./bytes";
import { type Digits, type List, type Options, readLine, refuse, Refused, type Text, type Value } from "./literals";

interface CommandRow {
  /** The options it takes. */
  readonly options: readonly string[];
  readonly writes: boolean;
}

const READ_OPTIONS = ["COLUMN", "COLUMNS", "VERSIONS", "TIMERANGE", "TIMESTAMP"] as const;
const row = (options: readonly string[] = [], writes = false): CommandRow =>
  Object.freeze({ options: Object.freeze(options), writes });

export const HBASE_COMMANDS = Object.freeze({
  scan: row(["LIMIT", "STARTROW", "STOPROW", "ROWPREFIXFILTER", ...READ_OPTIONS]),
  get: row(READ_OPTIONS),
  put: row([], true),
  deleteall: row([], true),
  list: row(),
  list_namespace: row(),
  list_namespace_tables: row(),
  describe: row(),
});
export type CommandName = keyof typeof HBASE_COMMANDS;

/** A column of one row, or a whole family where no qualifier is named. */
export interface ColumnName {
  readonly family: Buffer;
  readonly qualifier: Buffer | undefined;
}

/** What a scan or a get asks for. */
export interface Range {
  /** The first row, included. */
  readonly start: Buffer;
  /** The row behind the last, or undefined for the end of the table. */
  readonly stop: Buffer | undefined;
  /** Those to read, or none for every one. */
  readonly columns: readonly ColumnName[];
  readonly versions: number;
  /** The first time stamp and the one behind the last, by their digits. */
  readonly time: readonly [from: string, to: string] | undefined;
  /** The most rows of HBase, or undefined for every one. */
  readonly most: number | undefined;
}

type Written =
  | { readonly name: "scan" | "get"; readonly table: string; readonly range: Range }
  | {
      readonly name: "put";
      readonly table: string;
      readonly row: Buffer;
      readonly column: ColumnName & { readonly qualifier: Buffer };
      readonly value: Buffer;
      /** Its digits, or undefined for the server's clock. */
      readonly timestamp: string | undefined;
    }
  | {
      readonly name: "deleteall";
      readonly table: string;
      readonly row: Buffer;
      /** Undefined for the whole row. */
      readonly column: ColumnName | undefined;
    }
  | { readonly name: "list" | "list_namespace" }
  | { readonly name: "list_namespace_tables"; readonly namespace: string }
  | { readonly name: "describe"; readonly table: string };

export type EditorCommand = Written & { readonly writes: boolean };
export type ReadCommand = Extract<EditorCommand, { readonly name: "scan" | "get" }>;
export type WriteCommand = Extract<EditorCommand, { readonly name: "put" | "deleteall" }>;

const MAX_TEXT = 1_048_576;
const MAX_ROW = 32_767;
/** The longest row of a get, whose address holds it as the first row and the last, in up to three letters a byte. */
const MAX_READ_ROW = 2_500;
const MAX_COLUMNS = 100;
const MAX_VERSIONS = 100;
const MAX_LIMIT = 2_147_483_647;
/** The last number of a time stamp, which HBase takes for "now". */
const LAST_TIME = BigInt("9223372036854775807");
const ONE = BigInt(1);

/** The names HBase lets a namespace and a table have: letters and digits of any script. */
export const NAMESPACE_NAME = /^[\p{L}\p{Nd}_]+$/u;
export const TABLE_NAME = /^(?:[\p{L}\p{Nd}_]+:)?[\p{L}\p{Nd}_][\p{L}\p{Nd}_.-]*$/u;

const TAKES =
  "This is no command Studio runs here. It takes scan, get, put, deleteall, list, list_namespace, list_namespace_tables and describe.";
const NO_DDL = "Studio creates, changes and drops no table or namespace of HBase.";
const NOT_YET = "Not in this version. Read the cell and write it with put.";
const SHOWN = "Not a command here. The tree, the source of a table and the overview show it.";

const all = (names: readonly string[], sentence: string) => Object.fromEntries(names.map((name) => [name, sentence]));

/** The commands of the hbase shell that are left out, each with its reason. */
export const LEFT_OUT: Readonly<Record<string, string>> = Object.freeze({
  delete:
    "delete takes away the newest version alone, and an older value shows again. The REST server has no such request. Use deleteall for the column.",
  count: "count reads every row of the table. Use scan with LIMIT to look at some.",
  ...all(
    [
      "create",
      "alter",
      "disable",
      "enable",
      "drop",
      "truncate",
      "truncate_preserve",
      "create_namespace",
      "drop_namespace",
      "alter_namespace",
      "disable_all",
      "drop_all",
      "enable_all",
      "clone_table_schema",
    ],
    NO_DDL,
  ),
  ...all(["incr", "append"], NOT_YET),
  ...all(["exists", "is_enabled", "is_disabled", "status", "version", "list_regions"], SHOWN),
});

/** The options of the hbase shell that are left out, each with its reason. */
export const OPTIONS_LEFT_OUT: Readonly<Record<string, string>> = Object.freeze({
  FILTER:
    "FILTER is not offered: some filters count over the whole scan, and Studio reads a scan in parts. Name columns, a range or a prefix.",
  ...all(
    [
      "REVERSED",
      "RAW",
      "CACHE",
      "CACHE_BLOCKS",
      "MAXLENGTH",
      "FORMATTER",
      "FORMATTER_CLASS",
      "CONSISTENCY",
      "ATTRIBUTES",
      "AUTHORIZATIONS",
      "ISOLATION_LEVEL",
      "READ_TYPE",
      "ALLOW_PARTIAL_RESULTS",
      "ALL_METRICS",
      "METRICS",
    ],
    "This option of the hbase shell is not offered.",
  ),
});

const QUOTED = "A table, a row, a column and a value stand between quotes.";
const META_ORDER =
  "Studio reads no rows of hbase:meta: they stand in another order than those of other tables. The source of a table lists its regions.";
const FORMS: Readonly<Record<CommandName, string>> = Object.freeze({
  scan: "Write scan '<table>', and options behind it, for example {LIMIT => 10}.",
  get: "Write get '<table>', '<row>', and columns or options behind it.",
  put: "Write put '<table>', '<row>', '<family>:<qualifier>', '<value>', and a time stamp behind it where one is wanted.",
  deleteall: "Write deleteall '<table>', '<row>', and a column behind it where not the whole row is meant.",
  list: "list takes no pattern here.",
  list_namespace: "list_namespace takes no pattern here.",
  list_namespace_tables: "Write list_namespace_tables '<namespace>'.",
  describe: "Write describe '<table>'.",
});

function textOf(value: Value | undefined): Buffer {
  return value?.kind === "text" ? value.bytes : refuse(QUOTED);
}

function tableOf(value: Value | undefined): string {
  const name = plainText(textOf(value)) ?? "";
  if (!TABLE_NAME.test(name)) refuse("This is no name a table of HBase can have.");
  return name.replace(/^default:/, "");
}

function rowOf(value: Value | undefined): Buffer {
  const bytes = textOf(value);
  if (bytes.length === 0) refuse("A row has a key of at least one byte.");
  return withinRow(bytes);
}

function withinRow(bytes: Buffer): Buffer {
  return bytes.length > MAX_ROW ? refuse("A row's key has at most 32,767 bytes.") : bytes;
}

const COLON = 0x3a;
const CONVERTER = /:(?:to[A-Za-z]|c\()/;

/** `<family>` or `<family>:<qualifier>`. */
function columnOf(value: Value | undefined): ColumnName {
  const bytes = textOf(value);
  const colon = bytes.indexOf(COLON);
  const family = colon === -1 ? bytes : bytes.subarray(0, colon);
  if (family.length === 0) refuse("A column begins with its family.");
  if (plainText(family) === undefined) refuse("The name of a column family is plain text.");
  if (colon === -1) return { family, qualifier: undefined };
  const qualifier = bytes.subarray(colon + 1);
  if (CONVERTER.test(qualifier.toString("latin1"))) {
    refuse("A converter behind a column is not offered: Studio shows the bytes as they are stored.");
  }
  return { family, qualifier };
}

function columnsOf(values: readonly (Text | Digits)[]): readonly ColumnName[] {
  if (values.length === 0) refuse("A list of columns names at least one.");
  if (values.length > MAX_COLUMNS) refuse(`A command names at most ${MAX_COLUMNS} columns.`);
  return values.map(columnOf);
}

const itemsOf = (value: Text | Digits | List): readonly (Text | Digits)[] =>
  value.kind === "list" ? value.items : [value];

function numberOf(value: Value, most: number, sentence: string): number {
  const number = value.kind === "digits" ? Number(value.digits) : 0;
  return number >= 1 && number <= most ? number : refuse(sentence);
}

const TIME = `A time stamp is a whole number up to ${LAST_TIME - ONE}.`;
function timeOf(value: Value | undefined, most = LAST_TIME - ONE): bigint {
  const time = value?.kind === "digits" ? BigInt(value.digits) : refuse(TIME);
  return time <= most ? time : refuse(TIME);
}

/** The time range of `TIMERANGE` or `TIMESTAMP`. */
function timesOf(options: Options): Range["time"] {
  const [range, one] = [options.get("TIMERANGE"), options.get("TIMESTAMP")];
  if (one !== undefined) {
    if (range !== undefined) refuse("TIMERANGE and TIMESTAMP do not go together.");
    const time = timeOf(one);
    return [String(time), String(time + ONE)];
  }
  if (range === undefined) return undefined;
  if (range.kind !== "list" || range.items.length !== 2) refuse("TIMERANGE is written [from, to].");
  const [first, last] = itemsOf(range);
  const [from, to] = [timeOf(first), timeOf(last, LAST_TIME)];
  return from < to ? [String(from), String(to)] : refuse("TIMERANGE begins before it ends.");
}

/** What `options` say of columns, versions and times, which a scan and a get read alike. */
function narrowed(options: Options): Pick<Range, "columns" | "versions" | "time"> {
  const [one, many, versions] = [options.get("COLUMN"), options.get("COLUMNS"), options.get("VERSIONS")];
  if (one !== undefined && many !== undefined) refuse("COLUMN and COLUMNS do not go together.");
  const named = one ?? many;
  return {
    columns: named === undefined ? [] : columnsOf(itemsOf(named)),
    versions: versions === undefined ? 1 : numberOf(versions, MAX_VERSIONS, `VERSIONS is 1 to ${MAX_VERSIONS}.`),
    time: timesOf(options),
  };
}

/** The table of a read. */
function readTable(value: Value | undefined): string {
  const table = tableOf(value);
  return table === "hbase:meta" ? refuse(META_ORDER) : table;
}

function readScan(values: readonly Value[], options: Options): Written {
  if (values.length !== 1) refuse(FORMS.scan);
  const table = readTable(values[0]);
  const rowIn = (name: string): Buffer | undefined => {
    const value = options.get(name);
    return value === undefined ? undefined : withinRow(textOf(value));
  };
  const [from, to, prefix] = [rowIn("STARTROW"), rowIn("STOPROW"), rowIn("ROWPREFIXFILTER")];
  if (prefix !== undefined && (from !== undefined || to !== undefined)) {
    refuse("ROWPREFIXFILTER stands without STARTROW and STOPROW.");
  }
  const limit = options.get("LIMIT");
  const stop = prefix === undefined ? to : behindPrefix(prefix);
  return {
    name: "scan",
    table,
    range: {
      ...narrowed(options),
      start: prefix ?? from ?? Buffer.alloc(0),
      stop: stop?.length === 0 ? undefined : stop,
      most: limit === undefined ? undefined : numberOf(limit, MAX_LIMIT, "LIMIT is 1 to 2147483647."),
    },
  };
}

function readGet([table, rowValue, ...named]: readonly Value[], options: Options): Written {
  if (table === undefined || rowValue === undefined) return refuse(FORMS.get);
  if (named.length > 0 && options.size > 0) refuse("Name the columns of a get as words or in its options.");
  if (named.some(({ kind }) => kind === "list") && named.length > 1) refuse(FORMS.get);
  const start = rowOf(rowValue);
  if (start.length > MAX_READ_ROW) refuse("A get takes a row of up to 2,500 bytes, so that one address holds it.");
  const { columns, versions, time } = narrowed(options);
  return {
    name: "get",
    table: readTable(table),
    range: {
      start,
      stop: Buffer.concat([start, Buffer.alloc(1)]),
      columns: named.length === 0 ? columns : columnsOf(named.flatMap(itemsOf)),
      versions,
      time,
      most: undefined,
    },
  };
}

/** The table of a write. */
function writtenTable(value: Value | undefined): string {
  const table = tableOf(value);
  return table.startsWith("hbase:")
    ? refuse("Studio writes to no table of the namespace hbase, which HBase keeps for itself.")
    : table;
}

function readPut(values: readonly Value[]): Written {
  if (values.length < 4 || values.length > 5) refuse(FORMS.put);
  const [table, rowValue, column, value, time] = values;
  const { family, qualifier } = columnOf(column);
  if (qualifier === undefined) return refuse("A put names its column as '<family>:<qualifier>'.");
  return {
    name: "put",
    table: writtenTable(table),
    row: rowOf(rowValue),
    column: { family, qualifier },
    value: textOf(value),
    timestamp: time === undefined ? undefined : String(timeOf(time)),
  };
}

function readDeleteAll(values: readonly Value[]): Written {
  const [table, rowValue, column] = values;
  if (values.length > 3) refuse("deleteall takes a table, a row and a column here, and no time stamp.");
  if (rowValue === undefined) return refuse(FORMS.deleteall);
  return {
    name: "deleteall",
    table: writtenTable(table),
    row: rowOf(rowValue),
    column: column === undefined ? undefined : columnOf(column),
  };
}

function namespaceOf(values: readonly Value[]): string {
  if (values.length !== 1) refuse(FORMS.list_namespace_tables);
  const name = plainText(textOf(values[0])) ?? "";
  return NAMESPACE_NAME.test(name) ? name : refuse("This is no name a namespace of HBase can have.");
}

function checkOptions(name: CommandName, options: Options): void {
  const known: ReadonlySet<string> = new Set(HBASE_COMMANDS[name].options);
  for (const option of options.keys()) {
    if (known.has(option)) continue;
    if (Object.hasOwn(OPTIONS_LEFT_OUT, option)) refuse(OPTIONS_LEFT_OUT[option] as string);
    refuse(known.size === 0 ? `${name} takes no options here.` : `${name} takes the options ${[...known].join(", ")}.`);
  }
}

function written(name: CommandName, values: readonly Value[], options: Options): Written {
  switch (name) {
    case "scan":
      return readScan(values, options);
    case "get":
      return readGet(values, options);
    case "put":
      return readPut(values);
    case "deleteall":
      return readDeleteAll(values);
    case "list_namespace_tables":
      return { name, namespace: namespaceOf(values) };
    case "describe":
      return { name, table: values.length === 1 ? tableOf(values[0]) : refuse(FORMS.describe) };
    default:
      return values.length === 0 ? { name } : refuse(FORMS[name]);
  }
}

function read(text: string): EditorCommand {
  if (exceedsUtf8Bytes(text, MAX_TEXT)) refuse("The command is larger than 1 MiB.");
  const line = readLine(text);
  const said = line.name === "desc" ? "describe" : line.name;
  if (Object.hasOwn(LEFT_OUT, said)) refuse(LEFT_OUT[said] as string);
  if (!Object.hasOwn(HBASE_COMMANDS, said)) refuse(TAKES);
  const name = said as CommandName;
  const options = line.options ?? new Map();
  checkOptions(name, options);
  return { ...written(name, line.values, options), writes: HBASE_COMMANDS[name].writes };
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
