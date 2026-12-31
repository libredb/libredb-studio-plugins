/** What the trees of both models share: the shape of a tree, the reading of many objects, and the parts of a source. */
import {
  applySourceBound,
  type ColumnSchema,
  type DatabaseObject,
  indentedJson,
  type KindCount,
  type ObjectDetail,
  type ObjectDetailBatch,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
  type TreeContainersAnswer,
} from "@libredb/provider-sdk/calls";
import { IotdbError, refusedBeforeSend } from "./errors";
import type { Reader, Row, WholeAnswer } from "./reads";

/** The most containers a tree shows, and the most objects of one kind in a container. */
export const MAX_LISTED = 10_000;
/** The most columns, or series, an object is described with. */
export const MAX_OBJECT_COLUMNS = 5_000;
const MAX_DESCRIBED = 200;

export const NOT_THERE = "The server no longer has it, or this user may not see it: refresh the tree.";

export const counted = (count: number): string => count.toLocaleString("en-US");

/** The tree of one model, whose containers have one level. */
export interface ObjectTree {
  containers(read: Reader): Promise<TreeContainersAnswer>;
  count(read: Reader, container: string): Promise<Readonly<Record<string, KindCount>>>;
  /** The objects of a kind, by name. */
  list(read: Reader, container: string, kind: string): Promise<readonly DatabaseObject[]>;
  columns(read: Reader, place: ObjectPlace): Promise<readonly ColumnSchema[]>;
  /** The parts of an object's source, the definition first. */
  parts(kind: string): readonly [SourcePart, ...SourcePart[]];
}

export interface ObjectPlace {
  readonly container: string;
  readonly name: string;
}

export interface SourcePart {
  readonly id: string;
  readonly label: string;
  readonly read: (read: Reader, place: ObjectPlace) => Promise<string | WrittenPart>;
}

/** A text and how it came to be; a text alone is JSON the package wrote from the server's rows. */
export interface WrittenPart {
  readonly text: string;
  readonly language?: "sql";
  readonly truncated?: { readonly limit: number; readonly reason: string };
}

export function containerOf(container: readonly string[]): string {
  const [name, ...rest] = container;
  if (name === undefined || rest.length > 0) {
    throw refusedBeforeSend("The tree of IoTDB has one level above its objects. Nothing was sent.");
  }
  return name;
}

function placeOf(path: readonly string[]): ObjectPlace {
  const [container, name, ...rest] = path;
  if (container === undefined || name === undefined || rest.length > 0) {
    throw refusedBeforeSend("An object of IoTDB is named by its container and its own name. Nothing was sent.");
  }
  return { container, name };
}

/** A whole number, however large, or undefined for anything else. */
export function countOf(value: unknown): number | undefined {
  const count = typeof value === "string" && /^\d{1,20}$/.test(value) ? Number(value) : value;
  return typeof count === "number" && Number.isFinite(count) && count >= 0 ? count : undefined;
}

/** Whether a failure is the server's word on one statement, after which the session goes on. */
export function isAnswer(error: unknown): error is IotdbError {
  return error instanceof IotdbError && error.code !== undefined;
}

/** The rows of an answer by the server's names, without the members it holds no value for. */
export function recordsOf({ columns, rows }: WholeAnswer): readonly Readonly<Record<string, unknown>>[] {
  return rows.map((row: Row) =>
    Object.fromEntries(columns.map((name, at) => [name, row[at]] as const).filter(([, value]) => value !== null)),
  );
}

async function describe(tree: ObjectTree, read: Reader, path: readonly string[]): Promise<ObjectDetail> {
  return { path, columns: await tree.columns(read, placeOf(path)), indexes: [], foreignKeys: [] };
}

export function describeOne(tree: ObjectTree, read: Reader, path: readonly string[]): Promise<ObjectDetail> {
  return describe(tree, read, path);
}

/** One that cannot be read is left out, since it may have been dropped meanwhile. */
export async function describeAll(
  tree: ObjectTree,
  read: Reader,
  {
    container,
    kind,
    limit = MAX_DESCRIBED,
  }: { readonly container: readonly string[]; readonly kind: string; readonly limit?: number },
): Promise<ObjectDetailBatch> {
  const paths = (await tree.list(read, containerOf(container), kind)).map(({ path }) => path);
  const details: ObjectDetail[] = [];
  let failure: IotdbError | undefined;
  for (const path of paths.slice(0, limit)) {
    try {
      details.push(await describe(tree, read, path));
    } catch (error) {
      if (!isAnswer(error) && !(error instanceof ObjectError)) throw error;
      failure ??= error;
    }
  }
  if (failure !== undefined && details.length === 0) throw failure;
  return {
    details,
    ...(paths.length > limit ? { truncated: { limit, reason: `Only the first ${counted(limit)} were read.` } } : {}),
  };
}

/** What the package says of one object alone, after which the others are read all the same. */
export class ObjectError extends IotdbError {
  constructor(message: string) {
    super("query", message);
    this.name = "ObjectError";
  }
}

/** One value as JSON on a line, bytes as hexadecimal digits. */
function jsonOf(value: unknown): string {
  return JSON.stringify(value, (_, each: unknown) =>
    each instanceof Uint8Array ? Buffer.from(each).toString("hex") : each,
  );
}

/** A record as JSON of several lines. */
export function rendered(record: Readonly<Record<string, unknown>>): string {
  return indentedJson(JSON.parse(jsonOf(record)));
}

/** The first `limit` of `records`, one on a line. */
export function lined(records: readonly unknown[], limit: number, noun: string): WrittenPart {
  const lines = records.slice(0, limit).map(jsonOf);
  return {
    text: lines.length === 0 ? "[]" : `[\n${lines.join(",\n")}\n]`,
    ...(records.length > limit
      ? { truncated: { limit, reason: `Only the first ${counted(limit)} ${noun} were read.` } }
      : {}),
  };
}

/** One part, or why the server does not give it. */
async function partOf(read: Reader, place: ObjectPlace, { id, label, read: readPart }: SourcePart) {
  try {
    const answer = await readPart(read, place);
    const {
      text: whole,
      language = "json",
      truncated: rowsLeftOut,
    }: Omit<WrittenPart, "language"> & { readonly language?: "json" | "sql" } = typeof answer === "string"
      ? { text: answer }
      : answer;
    const { text, truncated = rowsLeftOut } = applySourceBound(whole, SOURCE_CHARACTER_LIMIT);
    const origin = language === "sql" ? ("regenerated" as const) : ("rendered" as const);
    return {
      id,
      label,
      text,
      language,
      form: "partial" as const,
      origin,
      ...(truncated === undefined ? {} : { truncated }),
    };
  } catch (error) {
    if (!isAnswer(error) && !(error instanceof ObjectError)) throw error;
    return { id, label, unavailable: error.message };
  }
}

export async function readSource(
  tree: ObjectTree,
  read: Reader,
  path: readonly string[],
  kind: string,
): Promise<ObjectSourceDocument> {
  const place = placeOf(path);
  const [first, ...others] = tree.parts(kind);
  const parts: [ObjectSourcePart, ...ObjectSourcePart[]] = [await partOf(read, place, first)];
  for (const part of others) parts.push(await partOf(read, place, part));
  return { path, kind, parts };
}
