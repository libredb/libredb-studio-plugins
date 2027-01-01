/**
 * The tree: the namespaces, each with its whole name as one segment, and the tables and views of one of them. What an
 * object holds is read when it is asked for, since the protocol has no request that reads many.
 */
import type {
  ColumnSchema,
  DatabaseObject,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
} from "@libredb/provider-sdk/calls";
import { type Field, identifiersIn, type Schema, tableIn, viewIn, type ViewMetadata } from "./answers";
import type { Client, Send } from "./client";
import { IcebergError, isOfOneAnswer, refusedBeforeSend, TotalReached } from "./errors";
import { type Listed, listed, MAX_NAMES } from "./listed";
import { isName, NAME_FORM, partsOf } from "./names";
import { NO_VIEWS } from "./notices";
import { schemaOf, currentSchemaOf, typeText } from "./types";
import { defaultCell, digitsOf } from "./values";

export type Kind = "table" | "view";

export interface TreeScope {
  readonly send: Send;
  readonly canAsk: Client["canAsk"];
  readonly listsViews: boolean;
}

type Name = readonly string[];

/** The most objects described at once, and how many of them are read at a time: one may take 24 MiB. */
const MAX_DESCRIBED = 100;
const AT_ONCE = 2;
/** The most columns of one object. */
const MAX_COLUMNS = 5_000;

const many = (count: number): string => count.toLocaleString("en-US");
const TOO_MANY_COLUMNS = `This has more than ${many(MAX_COLUMNS)} columns, more than the tree shows. Use schema in the editor.`;
const NOT_A_PATH = "An object of the tree is named by its namespace and its name.";

/** The namespace a container's path names. */
export function namespaceOf(path: Name): Name {
  const [text = "", ...rest] = path;
  const parts = rest.length > 0 ? undefined : partsOf(text);
  if (parts === undefined) throw refusedBeforeSend(NAME_FORM);
  return parts;
}

export interface Named {
  readonly namespace: Name;
  readonly name: string;
}

/** The namespace and the name an object's path names. */
export function namedBy(path: Name): Named {
  const [namespace = "", name = "", ...rest] = path;
  if (rest.length > 0 || !isName(name)) throw refusedBeforeSend(NOT_A_PATH);
  return { namespace: namespaceOf([namespace]), name };
}

export function kindOf(kind: string): Kind {
  if (kind !== "table" && kind !== "view") throw refusedBeforeSend("The tree has tables and views alone.");
  return kind;
}

/** The names of one kind in `namespace`, as the catalog lists them. */
export async function namesIn(
  { send, listsViews }: Pick<TreeScope, "send" | "listsViews">,
  namespace: Name,
  kind: Kind,
): Promise<Listed> {
  if (kind === "view" && !listsViews) throw new IcebergError("query", NO_VIEWS);
  const name = kind === "table" ? "tables" : "views";
  return listed(send, (page) => ({ name, namespace, ...page }), identifiersIn);
}

/** Whether the tree can hold `name` and ask for it. */
export function isShown({ canAsk }: Pick<TreeScope, "canAsk">, { namespace, name }: Named, kind: Kind): boolean {
  if (!isName(name)) return false;
  return canAsk(
    kind === "table"
      ? { name: "table", namespace, table: name, snapshots: "refs" }
      : { name: "view", namespace, view: name },
  );
}

/** Fails where a namespace whose lists are empty is not there: a catalog may answer an empty list for one. */
export async function requireNamespace(send: Send, namespace: Name): Promise<void> {
  try {
    await send({ name: "namespace", namespace });
  } catch (error) {
    if (!isOfOneAnswer(error) || error.facts.status === 404) throw error;
  }
}

/** The names the tree shows, without those it has no spelling for. */
async function treeNames(scope: TreeScope, namespace: Name, kind: Kind): Promise<readonly string[]> {
  const { names, whole } = await namesIn(scope, namespace, kind);
  if (!whole) {
    throw new IcebergError(
      "query",
      `This namespace has more than ${many(MAX_NAMES)} ${kind}s, more than the tree lists. Use list in the editor.`,
    );
  }
  return names.map(([name = ""]) => name).filter((name) => isShown(scope, { namespace, name }, kind));
}

const KINDS: readonly Kind[] = ["table", "view"];

export async function countObjects(scope: TreeScope, container: Name): Promise<Readonly<Record<string, KindCount>>> {
  const namespace = namespaceOf(container);
  const unavailable = (error: unknown): KindCount => {
    if (isOfOneAnswer(error) || (error instanceof IcebergError && error.kind === "query")) {
      return { unavailable: error.message };
    }
    throw error;
  };
  const counts = await Promise.all(
    KINDS.map((kind) => treeNames(scope, namespace, kind).then((names) => ({ count: names.length }), unavailable)),
  );
  const hasNone = counts.every((each) => "unavailable" in each || each.count === 0);
  if (hasNone && counts.some((each) => "count" in each)) {
    const gone = await requireNamespace(scope.send, namespace).then(() => undefined, unavailable);
    if (gone !== undefined) return Object.fromEntries(KINDS.map((kind) => [kind, gone]));
  }
  return Object.fromEntries(KINDS.map((kind, at) => [kind, counts[at] as KindCount]));
}

export async function listObjects(
  scope: TreeScope,
  container: Name,
  wanted: string,
): Promise<readonly DatabaseObject[]> {
  const namespace = namespaceOf(container);
  const kind = kindOf(wanted);
  const names = await treeNames(scope, namespace, kind);
  if (names.length === 0) await requireNamespace(scope.send, namespace);
  return names.map((name) => ({ path: [...container, name], name, kind }));
}

function columnsOf(schema: Schema | undefined): readonly ColumnSchema[] {
  if (schema === undefined) return [];
  const { fields, "identifier-field-ids": ids = [] } = schema;
  if (fields.length > MAX_COLUMNS) throw new IcebergError("byte-budget-refusal", TOO_MANY_COLUMNS);
  const identifiers = new Set(ids.map(digitsOf));
  return fields.map(({ id, name, type, required, "write-default": preset }: Field): ColumnSchema => {
    const shown = typeof preset === "object" ? null : defaultCell(preset);
    return {
      name,
      type: typeText(type),
      nullable: required !== true,
      isPrimary: id !== undefined && identifiers.has(digitsOf(id)),
      ...(shown === null ? {} : { defaultValue: String(shown) }),
    };
  });
}

/** The version of a view that is in force, or undefined where the view names none. */
export const currentVersionOf = ({ versions = [], "current-version-id": id }: ViewMetadata) =>
  versions.find(({ "version-id": own }) => own !== undefined && id !== undefined && digitsOf(own) === digitsOf(id));

/** The schema a view's rows have. */
export const viewSchemaOf = (metadata: ViewMetadata): Schema | undefined =>
  schemaOf(metadata.schemas ?? [], currentVersionOf(metadata)?.["schema-id"]);

async function detailOf(send: Send, path: Name, kind: Kind): Promise<ObjectDetail> {
  const { namespace, name } = namedBy(path);
  const schema =
    kind === "table"
      ? currentSchemaOf(
          tableIn((await send({ name: "table", namespace, table: name, snapshots: "refs" })).body).metadata,
        )
      : viewSchemaOf(viewIn((await send({ name: "view", namespace, view: name })).body).metadata);
  return { path, columns: columnsOf(schema), indexes: [], foreignKeys: [] };
}

export const describeObject = ({ send }: TreeScope, path: Name, kind: string): Promise<ObjectDetail> =>
  detailOf(send, path, kindOf(kind));

export async function describeObjects(
  scope: TreeScope,
  container: Name,
  wanted: string,
  limit = MAX_DESCRIBED,
): Promise<ObjectDetailBatch> {
  const kind = kindOf(wanted);
  const names = await treeNames(scope, namespaceOf(container), kind);
  const most = Math.min(limit, MAX_DESCRIBED);
  const details: ObjectDetail[] = [];
  let atTotal: string | undefined;
  for (let at = 0; at < Math.min(names.length, most) && atTotal === undefined; at += AT_ONCE) {
    const few = names.slice(at, Math.min(at + AT_ONCE, most));
    // oxlint-disable-next-line no-await-in-loop -- a few at a time, since each may be as large as one answer may be.
    const read = await Promise.allSettled(few.map((name) => detailOf(scope.send, [...container, name], kind)));
    for (const each of read) {
      if (each.status === "fulfilled") details.push(each.value);
      else if (each.reason instanceof TotalReached) atTotal = each.reason.message;
      else if (!isOfOneAnswer(each.reason)) throw each.reason;
    }
  }
  if (details.length === names.length) return { details };
  const why = atTotal ?? "one the catalog does not give to this sign-in, or fails to read, is left out.";
  return {
    details,
    truncated: {
      limit: most,
      reason: `${many(details.length)} of ${many(names.length)} are described: at most ${most} are read at once, and ${why}`,
    },
  };
}
