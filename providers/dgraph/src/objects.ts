/**
 * The tree: the types of the store, its predicates, and its edges, which are the predicates that lead to nodes. All of
 * it is read from one answer, so an object says what it is without another request.
 */
import type {
  ColumnSchema,
  DatabaseObject,
  IndexSchema,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
} from "@libredb/provider-sdk/calls";
import { DgraphError, notSent } from "./errors";
import { type Predicate, type Read, readSchema, type Schema } from "./schema";

const MAX_NAMES = 10_000;
const MAX_DESCRIBED = 200;
const KINDS = Object.freeze({ type: "types", predicate: "predicates", edge: "edges" });
export type Kind = keyof typeof KINDS;

/** What a type may name that the schema does not have for this user. */
const NOT_READABLE = "not readable or not declared";
const GONE = "Dgraph does not have this object, or this user may not read it. Refresh the tree.";

/** The order of two texts by code point, which the default sort's code units are not. */
function byCodePoint(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

const kindOf = ({ type }: Predicate): Kind => (type === "uid" ? "edge" : "predicate");

function namesIn({ predicates, types }: Schema, kind: Kind): readonly string[] {
  if (kind === "type") return [...types.keys()];
  return [...predicates.values()].filter((each) => kindOf(each) === kind).map(({ name }) => name);
}

const tooMany = (kind: Kind): string =>
  `This store has more than ${MAX_NAMES.toLocaleString("en-US")} ${KINDS[kind]}, more than the tree lists.`;

/** The names of a kind in their order, where they are no more than the tree lists. */
function listedIn(schema: Schema, kind: Kind): readonly string[] {
  const names = namesIn(schema, kind);
  if (names.length > MAX_NAMES) throw new DgraphError("query", tooMany(kind));
  return names.toSorted(byCodePoint);
}

export async function countObjects(read: Read): Promise<Readonly<Record<string, KindCount>>> {
  const schema = await readSchema(read);
  return Object.fromEntries(
    (Object.keys(KINDS) as Kind[]).map((kind) => {
      const count = namesIn(schema, kind).length;
      return [kind, count > MAX_NAMES ? { unavailable: tooMany(kind) } : { count }];
    }),
  );
}

export async function listObjects(read: Read, kind: Kind): Promise<readonly DatabaseObject[]> {
  return listedIn(await readSchema(read), kind).map((name) => ({ path: [name], name, kind }));
}

const ID: ColumnSchema = { name: "uid", type: "uid", nullable: false, isPrimary: true };

/** The type as Dgraph's schema writes it. */
function typeOf({ type, isList, hasLanguages }: Predicate): string {
  return `${isList ? `[${type}]` : type}${hasLanguages ? " @lang" : ""}`;
}

/** A field of a type. One that begins with ~ is an edge read from its other end. */
function columnOf({ predicates }: Schema, name: string): ColumnSchema {
  const predicate = predicates.get(name);
  const reversed = name.startsWith("~") ? predicates.get(name.slice(1)) : undefined;
  const type = predicate === undefined ? (reversed === undefined ? NOT_READABLE : "[uid]") : typeOf(predicate);
  return { name, type, nullable: true, isPrimary: false };
}

/** What the server keeps of a predicate to find nodes by it, an entry each. */
function indexesOf({ name, tokenizers, reverse, count, upsert, unique }: Predicate): IndexSchema[] {
  const marks = { reverse, count, upsert, unique };
  return [
    ...tokenizers.map((tokenizer) => `${name} (${tokenizer})`),
    ...Object.entries(marks).flatMap(([mark, isSet]) => (isSet ? [`${name} @${mark}`] : [])),
  ].map((index) => ({ name: index, columns: [name], unique: index === `${name} @unique` }));
}

function described(schema: Schema, kind: Kind, name: string): ObjectDetail | undefined {
  const predicate = schema.predicates.get(name);
  const isThere = predicate !== undefined && kindOf(predicate) === kind;
  const fields = kind === "type" ? schema.types.get(name) : isThere ? [name] : undefined;
  if (fields === undefined) return undefined;
  const columns = fields.map((field) => columnOf(schema, field));
  return {
    path: [name],
    columns: kind === "type" ? [ID, ...columns] : columns,
    indexes: fields.flatMap((field) => {
      const each = schema.predicates.get(field);
      return each === undefined ? [] : indexesOf(each);
    }),
    foreignKeys: [],
  };
}

export async function describeObject(read: Read, path: readonly string[], kind: Kind): Promise<ObjectDetail> {
  const [name, ...rest] = path;
  if (name === undefined || rest.length > 0) throw notSent("An object of Dgraph is named by its name alone.");
  const detail = described(await readSchema(read), kind, name);
  if (detail === undefined) throw new DgraphError("query", GONE);
  return detail;
}

export async function describeObjects(read: Read, kind: Kind, limit = MAX_DESCRIBED): Promise<ObjectDetailBatch> {
  const schema = await readSchema(read);
  const names = listedIn(schema, kind);
  const details = names.slice(0, limit).flatMap((name) => described(schema, kind, name) ?? []);
  const reason = `The first ${limit.toLocaleString("en-US")} ${KINDS[kind]} by name are described.`;
  return { details, ...(names.length > limit ? { truncated: { limit, reason } } : {}) };
}
