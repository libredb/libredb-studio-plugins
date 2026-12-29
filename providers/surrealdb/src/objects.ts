/**
 * The object tree: namespaces, their databases, and the tables, relation tables, views and functions of each. What a
 * sign-in is held to is known without a request; the rest is what the server's INFO statements answer.
 */
import type {
  ColumnSchema,
  Container,
  DatabaseObject,
  ForeignKeySchema,
  IndexSchema,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
  TreeContainersAnswer,
} from "@libredb/provider-sdk/calls";
import { ask, askMany, listOf, plain, textOf } from "./ask";
import { isRefusal, SurrealdbError } from "./errors";
import type { Send } from "./grpc-client";
import { headerScope, quotedName, type Scope, textOfName } from "./names";
import { type FieldReader, seenFields } from "./seen-fields";

export const KINDS = ["table", "relation", "view", "function"] as const;
export type Kind = (typeof KINDS)[number];

/** The kind the tree asks for, which Studio takes from the manifest. */
export function kindOf(kind: string): Kind {
  const found = KINDS.find((each) => each === kind);
  if (found === undefined) throw new TypeError(`no kind of the manifest: ${kind}`);
  return found;
}

const MAX_OBJECTS = 10_000;
const MAX_DESCRIBED = 200;
/** The tables one text asks about. */
const DESCRIBED_AT_ONCE = 50;
const TOO_MANY = {
  tables: "This database has more than 10,000 tables, more than the tree lists.",
  functions: "This database has more than 10,000 functions, more than the tree lists.",
} as const;
const MAY_NOT_LIST =
  "This user may not list what the database holds. A record user reads tables by their names in the editor.";
const NAME_A_NAMESPACE = "This user may not list the namespaces. Name one in Namespace.";

export const GONE = "This object is not there any more.";

const TABLES = "RETURN (INFO FOR DB STRUCTURE).tables.map(|$t| [$t.name, $t.kind.kind, $t.view != NONE])";
const FUNCTIONS = "RETURN (INFO FOR DB STRUCTURE).functions.map(|$f| $f.name)";

/** The parts of the path of an object, or of its database. */
export function placeOf(path: readonly string[]): { readonly scope: Scope; readonly name: string } {
  const [namespace, database, name = ""] = path;
  return { scope: headerScope({ namespace, database }), name };
}

const container = (path: readonly string[]): Container => ({
  path,
  name: path.at(-1) as string,
  level: path.length - 1,
});

const namesOf = (answer: unknown, list: string): string[] =>
  listOf(answer, list).flatMap((entry) => textOf(entry, "name") ?? []);

const notAllowed = (error: unknown): boolean => isRefusal(error) && error.kind === "permission";

async function listNamespaces(send: Send, { heldTo, scope }: Places): Promise<TreeContainersAnswer> {
  const one = (name: string) => ({ containers: [container([name])] });
  if (heldTo.namespace !== undefined) return one(heldTo.namespace);
  try {
    const names = namesOf(await ask(send, "INFO FOR ROOT STRUCTURE", {}), "namespaces");
    return { containers: names.map((name) => container([name])) };
  } catch (error) {
    // A token may be held to a place it does not name in a way this package reads.
    if (!notAllowed(error)) throw error;
    return scope.namespace === undefined
      ? { containers: [], needsConfiguration: NAME_A_NAMESPACE }
      : one(scope.namespace);
  }
}

/** What the listing of a session goes by: where its texts run, and what its sign-in is held to. */
export interface Places {
  readonly scope: Scope;
  readonly heldTo: Scope;
}

export async function listContainers(
  send: Send,
  places: Places,
  parent: readonly string[] | undefined,
): Promise<TreeContainersAnswer> {
  const [namespace] = parent ?? [];
  if (namespace === undefined) return listNamespaces(send, places);
  const one = (name: string) => ({ containers: [container([namespace, name])] });
  if (places.heldTo.database !== undefined) return one(places.heldTo.database);
  try {
    const answer = await ask(send, "INFO FOR NS STRUCTURE", headerScope({ namespace }));
    return { containers: namesOf(answer, "databases").map((name) => container([namespace, name])) };
  } catch (error) {
    const { scope } = places;
    if (notAllowed(error) && scope.namespace === namespace && scope.database !== undefined) return one(scope.database);
    throw error;
  }
}

/** The list a statement of the tree answered, bounded, a refusal of it in this package's words. */
function listed(result: Parameters<typeof plain>[0], what: keyof typeof TOO_MANY): readonly unknown[] {
  if (result !== undefined && "error" in result && notAllowed(result.error)) {
    throw new SurrealdbError("permission", MAY_NOT_LIST);
  }
  const list = plain(result);
  if (!Array.isArray(list)) return [];
  if (list.length > MAX_OBJECTS) throw new SurrealdbError("byte-budget-refusal", TOO_MANY[what]);
  return list;
}

/** The names of `kind` in what the tables' statement answered. */
function relationsOf(entries: readonly unknown[], kind: Kind): string[] {
  return entries.flatMap((entry) => {
    if (!Array.isArray(entry)) return [];
    const [name, form, isView] = entry as readonly unknown[];
    const its: Kind = isView === true ? "view" : form === "RELATION" ? "relation" : "table";
    return typeof name === "string" && its === kind ? [name] : [];
  });
}

const functionsOf = (entries: readonly unknown[]): string[] =>
  entries.flatMap((name) => (typeof name === "string" ? [`fn::${name}`] : []));

/** The names `read` answers as a count, or why there is none. */
function counted(read: () => readonly string[]): KindCount {
  try {
    return { count: read().length };
  } catch (error) {
    if (!(error instanceof SurrealdbError)) throw error;
    if (error.kind !== "byte-budget-refusal" && error.kind !== "permission") throw error;
    return { unavailable: error.message };
  }
}

export async function countObjects(send: Send, path: readonly string[]): Promise<Readonly<Record<string, KindCount>>> {
  const [tables, functions] = await askMany(send, { text: `${TABLES};\n${FUNCTIONS}`, scope: placeOf(path).scope }, 2);
  const relations = (kind: Kind) => counted(() => relationsOf(listed(tables, "tables"), kind));
  return {
    table: relations("table"),
    relation: relations("relation"),
    view: relations("view"),
    function: counted(() => functionsOf(listed(functions, "functions"))),
  };
}

async function namesIn(send: Send, path: readonly string[], kind: Kind): Promise<string[]> {
  const text = kind === "function" ? FUNCTIONS : TABLES;
  const [result] = await askMany(send, { text, scope: placeOf(path).scope }, 1);
  return kind === "function" ? functionsOf(listed(result, "functions")) : relationsOf(listed(result, "tables"), kind);
}

export async function listObjects(send: Send, path: readonly string[], kind: Kind): Promise<readonly DatabaseObject[]> {
  return (await namesIn(send, path, kind)).map((name) => ({ path: [...path, name], name, kind }));
}

/** The members of a kind at its top, as `none | record<a | b>` has two. */
function membersOf(kind: string): string[] {
  const members: string[] = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at <= kind.length; at += 1) {
    const each = kind[at];
    if (each === "<" || each === "[" || each === "{" || each === "(") depth += 1;
    else if (each === ">" || each === "]" || each === "}" || each === ")") depth -= 1;
    else if (each === undefined || (each === "|" && depth === 0)) {
      members.push(kind.slice(start, at).trim());
      start = at + 1;
    }
  }
  return members;
}

/** A name as the server writes it in a kind or a field's path: bare, or in backticks with escapes. */
const NAME = "(?:([A-Za-z0-9_]+)|`((?:\\\\[^]|[^\\\\`])+)`)";
const RECORD = new RegExp(`^record<${NAME}>$`);
const FIRST_NAME = new RegExp(`^${NAME}`);

/** The name of a match of one of these two, without its quotes. */
const unquoted = ([, bare, quoted]: readonly (string | undefined)[]): string | undefined =>
  bare ?? quoted?.replace(/\\([^])/g, "$1");

/** The first member of a field's path, which is all of it for a field that is not inside another. */
const firstName = (path: string): string => unquoted(FIRST_NAME.exec(path) ?? []) ?? path;

/** A field's path, a single name without its quotes. */
const fieldName = (path: string): string => (FIRST_NAME.exec(path)?.[0] === path ? firstName(path) : path);

function columnOf(field: unknown): readonly (ColumnSchema & { readonly links?: string })[] {
  const path = textOf(field, "name");
  if (path === undefined || path === "id" || /(?:\.|\[)\*\]?$/.test(path)) return [];
  const type = textOf(field, "kind") ?? "any";
  const members = membersOf(type);
  const defaultValue = textOf(field, "default");
  const values = members.filter((member) => member !== "none" && member !== "null");
  const links = values.length === 1 ? unquoted(RECORD.exec(values[0] as string) ?? []) : undefined;
  return [
    {
      name: fieldName(path),
      type,
      nullable: members.length > values.length || members.includes("any") || type.startsWith("option<"),
      isPrimary: false,
      ...(defaultValue === undefined ? {} : { defaultValue }),
      ...(links === undefined ? {} : { links }),
    },
  ];
}

/** An object's detail from what `INFO FOR TABLE ... STRUCTURE` answered. */
function detailOf(path: readonly string[], answer: unknown): ObjectDetail {
  const [namespace, database, table] = path as readonly [string, string, string];
  const id: ColumnSchema = { name: "id", type: `record<${table}>`, nullable: false, isPrimary: true };
  const fields = listOf(answer, "fields").flatMap(columnOf);
  const indexes = listOf(answer, "indexes").flatMap((index): IndexSchema[] => {
    const name = textOf(index, "name");
    if (name === undefined) return [];
    const columns = listOf(index, "cols").flatMap((column) => (typeof column === "string" ? [fieldName(column)] : []));
    return [{ name, columns, unique: textOf(index, "index")?.startsWith("UNIQUE") === true }];
  });
  const foreignKeys = fields.flatMap(({ name, links }): ForeignKeySchema[] =>
    links === undefined
      ? []
      : [
          {
            columnName: name,
            referencedTable: links,
            referencedPath: [namespace, database, links],
            referencedColumn: "id",
          },
        ],
  );
  return { path, columns: [id, ...fields.map(({ links: _, ...column }) => column)], indexes, foreignKeys };
}

const infoOf = (name: string): string => `INFO FOR TABLE ${quotedName(name)} STRUCTURE`;
const withoutColumns = (path: readonly string[]): ObjectDetail => ({ path, columns: [], indexes: [], foreignKeys: [] });

/** One object's detail, with the fields its first records have beside the defined ones. */
export async function describeOne(
  send: Send,
  path: readonly string[],
  kind: Kind,
  reader: FieldReader,
): Promise<ObjectDetail> {
  if (kind === "function") return withoutColumns(path);
  const { scope, name } = placeOf(path);
  const own = `RETURN (INFO FOR DB STRUCTURE).tables.filter(|$t| $t.name = ${textOfName(name)})[0]`;
  const [about, info] = await askMany(send, { text: `${own};\n${infoOf(name)}`, scope }, 2);
  const table = plain(about) ?? undefined;
  if (table === undefined) throw new SurrealdbError("query", GONE);
  const answer = plain(info);
  const fields = listOf(answer, "fields");
  const detail = detailOf(path, answer);
  const seen = await seenFields(send, { scope, name, table, fields, reader });
  const defined = new Set(["id", ...fields.flatMap((field) => firstName(textOf(field, "name") ?? ""))]);
  return { ...detail, columns: [...detail.columns, ...seen.filter((column) => !defined.has(column.name))] };
}

/**
 * The details of the first objects of a kind, without the fields their records have. A table the server refuses is left
 * out, since somebody may have dropped it after it was listed; where it refuses every one, that is the answer. Where
 * the answers pass what one call may take, those that were read by then are the answer.
 */
export async function describeAll(
  send: Send,
  path: readonly string[],
  { kind, limit = MAX_DESCRIBED }: { readonly kind: Kind; readonly limit?: number | undefined },
): Promise<ObjectDetailBatch> {
  const found = await namesIn(send, path, kind);
  const wanted = found.slice(0, limit);
  const details: ObjectDetail[] = [];
  let refused: SurrealdbError | undefined;
  const cut = (reason: string): ObjectDetailBatch => ({ details, truncated: { limit: details.length, reason } });
  if (kind === "function") details.push(...wanted.map((name) => withoutColumns([...path, name])));
  else {
    for (let from = 0; from < wanted.length; from += DESCRIBED_AT_ONCE) {
      const names = wanted.slice(from, from + DESCRIBED_AT_ONCE);
      const text = names.map(infoOf).join(";\n");
      try {
        // oxlint-disable-next-line no-await-in-loop -- one text after the other, so the bound ends the next one.
        const results = await askMany(send, { text, scope: placeOf(path).scope }, names.length);
        for (const [at, result] of results.entries()) {
          if ("error" in result) refused ??= result.error;
          else details.push(detailOf([...path, names[at] as string], plain(result)));
        }
      } catch (error) {
        if (!(error instanceof SurrealdbError) || error.kind !== "byte-budget-refusal" || details.length === 0) {
          throw error;
        }
        return cut(`Only ${details.length} were read. ${error.message}`);
      }
    }
  }
  if (details.length === 0 && refused !== undefined) throw refused;
  return found.length > limit ? cut(`Only the first ${limit.toLocaleString("en-US")} were read.`) : { details };
}
