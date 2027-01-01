/** The tree: the object classes and the attribute types of the server's schema, flat. */
import type { DatabaseObject, KindCount, ObjectDetail, ObjectDetailBatch } from "@libredb/provider-sdk/calls";
import type { Reader } from "./client";
import { LdapError, refusedBeforeSend } from "./errors";
import type { Schema, SchemaHolder, SchemaKind } from "./schema";

const KINDS = ["object_class", "attribute_type"] as const;

export function kindOf(kind: string): SchemaKind {
  const known = KINDS.find((each) => each === kind);
  if (known === undefined) throw refusedBeforeSend("The tree of LDAP has object classes and attribute types alone.");
  return known;
}

/** The name a path of the tree holds. */
function nameOf(path: readonly string[]): string {
  const [name = "", ...rest] = path;
  if (name === "" || rest.length > 0) throw refusedBeforeSend("A definition is named by its name alone.");
  return name;
}

async function schemaFor(holder: SchemaHolder, reader: Reader): Promise<Schema> {
  const reading = await holder.read(reader);
  if ("unavailable" in reading) throw new LdapError("query", reading.unavailable);
  return reading.schema;
}

export async function countObjects(holder: SchemaHolder, reader: Reader): Promise<Readonly<Record<string, KindCount>>> {
  const reading = await holder.read(reader);
  return Object.fromEntries(
    KINDS.map((kind) => [
      kind,
      "schema" in reading ? { count: reading.schema.names(kind).length } : { unavailable: reading.unavailable },
    ]),
  );
}

export async function listObjects(
  holder: SchemaHolder,
  reader: Reader,
  kind: string,
): Promise<readonly DatabaseObject[]> {
  const known = kindOf(kind);
  return (await schemaFor(holder, reader)).names(known).map((name) => ({ path: [name], name, kind: known }));
}

const detailOf = (schema: Schema, kind: SchemaKind, name: string): ObjectDetail => ({
  path: [name],
  columns: kind === "object_class" ? schema.columns(name) : [],
  indexes: [],
  foreignKeys: [],
});

/** The definition of a class or an attribute, as the server wrote it. */
export async function definitionOf(
  holder: SchemaHolder,
  reader: Reader,
  kind: string,
  path: readonly string[],
): Promise<string> {
  const [known, name] = [kindOf(kind), nameOf(path)];
  const text = (await schemaFor(holder, reader)).definition(known, name);
  if (text === undefined) throw new LdapError("query", "The schema has no definition of this name any more.");
  return text;
}

export async function describeObject(
  holder: SchemaHolder,
  reader: Reader,
  kind: string,
  path: readonly string[],
): Promise<ObjectDetail> {
  const [known, name] = [kindOf(kind), nameOf(path)];
  await definitionOf(holder, reader, kind, path);
  return detailOf(await schemaFor(holder, reader), known, name);
}

export async function describeObjects(
  holder: SchemaHolder,
  reader: Reader,
  kind: string,
  limit: number = Number.POSITIVE_INFINITY,
): Promise<ObjectDetailBatch> {
  const known = kindOf(kind);
  const schema = await schemaFor(holder, reader);
  const names = schema.names(known);
  return {
    details: names.slice(0, limit).map((name) => detailOf(schema, known, name)),
    ...(names.length > limit
      ? { truncated: { limit, reason: `The first ${limit.toLocaleString("en-US")} by name are described.` } }
      : {}),
  };
}
