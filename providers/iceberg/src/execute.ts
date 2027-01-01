/** One run of the editor's text: read, and answered part by part. */
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import { namespaceIn, type PartitionSpec, type Properties, type Snapshot, tableIn, viewIn } from "./answers";
import type { Client, Send } from "./client";
import { type EditorCommand, type Entity, type Parts, readCommand } from "./command";
import { IcebergError, refusedBeforeSend } from "./errors";
import { ancestry, byId, lacksOlder, newestEntryFirst, newestFirst, refNamesOf, refsOf } from "./history";
import { compareNames, isName, spelled } from "./names";
import {
  CUT,
  FIRST_NAMES,
  NO_NAMESPACE,
  NO_PROPERTIES,
  NO_REFS,
  NO_SNAPSHOT,
  NOTHING_HERE,
  OLDER_GONE,
  unshown,
  withheldOf,
  withheldLocations,
} from "./notices";
import { isShown, type Kind, namesIn, requireNamespace, type TreeScope } from "./objects";
import { pagedRead, type Reading, type Row } from "./pages";
import type { Positions } from "./positions";
import {
  DESCRIBE_COLUMNS,
  fieldRow,
  HISTORY_COLUMNS,
  historyRow,
  LIST_COLUMNS,
  namespaceRows,
  PROPERTY_COLUMNS,
  REF_COLUMNS,
  refRow,
  SCHEMA_COLUMNS,
  SNAPSHOT_COLUMNS,
  snapshotRow,
  SPEC_COLUMNS,
  type SpecField,
  specRow,
  tableRows,
  viewRows,
} from "./rows";
import type { Run } from "./runs";
import { shownName } from "./shown";
import { currentSchemaOf, fieldsOf, schemaOf, schemasOf, sourceNames } from "./types";
import { cutRow, digitsOf, numberCell } from "./values";
import { namespacesBelow } from "./walk";

/** The most rows of a part, and the most characters after which one ends. */
const MAX_PART = 500;
const MAX_PART_CHARACTERS = 4 * 1_048_576;
/** About what a row without its texts takes. */
const ROW_WEIGHT = 500;

export interface RunInput extends TreeScope {
  readonly positions: Positions;
  readonly run: Run;
  readonly statement: string;
  readonly page: PageBound;
}

/** What one command reads: its items, which become rows as they are asked for. */
interface Found<Item> {
  readonly items: readonly Item[];
  readonly rowOf: (item: Item) => Row;
  readonly notices?: readonly string[];
  /** Whether no item is left out. */
  readonly whole?: boolean;
  /** About what the items hold in memory. */
  readonly weight?: number;
}

interface Plan {
  readonly columns: readonly string[];
  readonly first: Reading;
}

const charactersOf = (row: Row): number =>
  row.reduce<number>((sum, cell) => {
    if (typeof cell === "string") return sum + cell.length;
    return typeof cell === "object" && cell !== null ? sum + JSON.stringify(cell).length : sum;
  }, 0);

/** The reading of `found` from the item `from` on. Its notices come with the first rows. */
function readingFrom<Item>(found: Found<Item>, from: number): Reading {
  const { items, rowOf, notices = [], whole = true, weight = 0 } = found;
  return async (_send, count) => {
    const rows: Row[] = [];
    const end = Math.min(items.length, from + Math.min(count, MAX_PART));
    let characters = 0;
    let isCut = false;
    for (let at = from; at < end && characters < MAX_PART_CHARACTERS; at += 1) {
      const { row, cut } = cutRow(rowOf(items[at] as Item));
      rows.push(row);
      characters += charactersOf(row);
      isCut ||= cut;
    }
    const next = from + rows.length;
    return {
      rows,
      next: next < items.length ? readingFrom({ ...found, notices: [] }, next) : undefined,
      notices: [...notices, ...(isCut ? [CUT] : [])],
      whole,
      weight: weight + 2 * characters + rows.length * ROW_WEIGHT,
    };
  };
}

const plan = <Item>(columns: readonly string[], find: (send: Send) => Promise<Found<Item>>): Plan => ({
  columns,
  first: async (send, count) => readingFrom(await find(send), 0)(send, count),
});

/** What is the row already. */
const asIs = (row: Row): Row => row;

interface Here {
  readonly namespace: Parts;
  readonly name: string;
}

/** The namespace and the name of a table or a view, whose name has two parts or more. */
const here = (of: Parts): Here => ({ namespace: of.slice(0, -1), name: of.at(-1) as string });

async function readTable(send: Send, of: Parts, snapshots: "all" | "refs") {
  const { namespace, name } = here(of);
  const { body, bytes } = await send({ name: "table", namespace, table: name, snapshots });
  return { table: tableIn(body), bytes };
}

async function readView(send: Send, of: Parts) {
  const { namespace, name } = here(of);
  return viewIn((await send({ name: "view", namespace, view: name })).body);
}

const readNamespace = async (send: Send, namespace: Parts): Promise<Properties> =>
  namespaceIn((await send({ name: "namespace", namespace })).body);

/** Whether the catalog said that there is no such thing, or that it has none of the kind. */
const isAbsent = (error: unknown, kind: Kind): boolean =>
  error instanceof IcebergError &&
  (error.facts.status === 404 || (kind === "view" && [400, 405, 406, 501].includes(error.facts.status ?? 0)));

/** What a description shows that is withheld: each is a value of an address. */
const describedAs = (rows: readonly Row[]): Found<Row> => ({
  items: rows,
  rowOf: asIs,
  notices: withheldLocations(rows.map(([, value]) => value)),
});

async function describe(send: Send, of: Parts, entity: Entity | "any"): Promise<Found<Row>> {
  const asTable = async () => describedAs(tableRows(of, (await readTable(send, of, "refs")).table));
  const asView = async () => describedAs(viewRows(of, await readView(send, of)));
  const asNamespace = async () => describedAs(namespaceRows(of, await readNamespace(send, of)));
  if (entity === "table") return asTable();
  if (entity === "view") return asView();
  if (entity === "namespace" || of.length === 1) return asNamespace();
  try {
    return await asTable();
  } catch (error) {
    if (!isAbsent(error, "table")) throw error;
  }
  try {
    return await asView();
  } catch (error) {
    if (!isAbsent(error, "view")) throw error;
  }
  try {
    return await asNamespace();
  } catch (error) {
    if (!isAbsent(error, "table")) throw error;
    const name = shownName(spelled(of));
    throw new IcebergError("query", `There is no table, view or namespace ${name}, or this sign-in may not see it.`);
  }
}

/** The properties of one thing, or one of them. */
async function properties(
  send: Send,
  { entity, of, property }: Extract<EditorCommand, { readonly name: "properties get" }>,
): Promise<Found<Row>> {
  const read = {
    table: async () => (await readTable(send, of, "refs")).table.metadata.properties ?? {},
    view: async () => (await readView(send, of)).metadata.properties ?? {},
    namespace: () => readNamespace(send, of),
  };
  const all = Object.entries(await read[entity]());
  const items = property === undefined ? all : all.filter(([name]) => name === property);
  if (property !== undefined && items.length === 0) {
    const named = `${entity} ${shownName(spelled(of))}`;
    throw new IcebergError("query", `The ${named} has no property ${shownName(property)}.`);
  }
  items.sort(([left], [right]) => compareNames(left, right));
  return {
    items,
    rowOf: asIs,
    notices: items.length === 0 ? [NO_PROPERTIES] : withheldOf(entity, items),
  };
}

/** The refusal of a part of a list, which stands as a notice beside the others. */
function asNotice(error: unknown): string {
  if (error instanceof IcebergError && (error.kind === "query" || error.kind === "permission")) return error.message;
  throw error;
}

interface Part {
  readonly kind: Entity;
  readonly names: readonly Parts[];
  readonly whole: boolean;
  readonly refusal?: string;
}

/** The rows of a list: each name as it is written, without those that have no spelling. */
function listRows(scope: TreeScope, parts: readonly Part[], none: string): Found<Row> {
  const items: Row[] = [];
  let left = 0;
  for (const { kind, names } of parts) {
    for (const name of names) {
      const isFine =
        kind === "namespace"
          ? name.every(isName) && scope.canAsk({ name: "namespace", namespace: name })
          : isShown(scope, here(name), kind);
      if (isFine) items.push([kind, spelled(name)]);
      else left += 1;
    }
  }
  const whole = parts.every((part) => part.whole && part.refusal === undefined);
  const refusals = parts.flatMap(({ refusal }) => (refusal === undefined ? [] : [refusal]));
  return {
    items,
    rowOf: asIs,
    whole: whole && left === 0,
    notices: [
      ...(items.length === 0 && left === 0 && whole ? [none] : []),
      ...(parts.every((part) => part.whole) ? [] : [FIRST_NAMES]),
      ...unshown(left),
      ...new Set(refusals),
    ],
  };
}

async function objectsPart(scope: TreeScope, namespace: Parts, kind: Kind): Promise<Part> {
  const { names, whole } = await namesIn(scope, namespace, kind);
  return { kind, names: names.map((name) => [...namespace, ...name]), whole };
}

async function list(scope: TreeScope, of: Parts | undefined): Promise<Found<Row>> {
  const namespaces = async (): Promise<Part> => ({ kind: "namespace", ...(await namespacesBelow(scope.send, of)) });
  if (of === undefined) return listRows(scope, [await namespaces()], NO_NAMESPACE);
  const orRefusal = (kind: Entity, part: Promise<Part>): Promise<Part> =>
    part.catch((error: unknown) => ({ kind, names: [], whole: true, refusal: asNotice(error) }));
  const parts = await Promise.all([
    orRefusal("namespace", namespaces()),
    objectsPart(scope, of, "table"),
    orRefusal("view", objectsPart(scope, of, "view")),
  ]);
  // A catalog may answer empty lists for a namespace that is not there.
  if (parts.every(({ names }) => names.length === 0)) await requireNamespace(scope.send, of);
  return listRows(scope, parts, NOTHING_HERE);
}

async function schema(send: Send, { of, id }: Extract<EditorCommand, { readonly name: "schema" }>) {
  const { table, bytes } = await readTable(send, of, "refs");
  const schemas = schemasOf(table.metadata);
  const found = id === undefined ? currentSchemaOf(table.metadata) : schemaOf(schemas, Number(id));
  if (found === undefined) {
    const has = schemas.slice(0, 20).map((each) => numberCell(each["schema-id"]));
    const which = id === undefined ? "names no schema that it has" : `has no schema ${id}`;
    const more = schemas.length > has.length ? " and more" : "";
    throw new IcebergError(
      "query",
      `The table ${which}. It has ${has.length === 0 ? "none" : `${has.join(", ")}${more}`}.`,
    );
  }
  const identifiers = new Set((found["identifier-field-ids"] ?? []).map(digitsOf));
  return { items: fieldsOf(found), rowOf: (field) => fieldRow(field, identifiers), weight: 2 * bytes } satisfies Found<
    ReturnType<typeof fieldsOf>[number]
  >;
}

async function spec(send: Send, of: Parts): Promise<Found<SpecField>> {
  const { metadata } = (await readTable(send, of, "refs")).table;
  const only = metadata["partition-spec"];
  const specs: readonly PartitionSpec[] = metadata["partition-specs"] ?? (only === undefined ? [] : [{ fields: only }]);
  const current = metadata["default-spec-id"];
  const nameOf = sourceNames(metadata);
  const items = specs.flatMap(({ "spec-id": id, fields }) => {
    const isCurrent =
      specs.length === 1 || (id !== undefined && current !== undefined && digitsOf(id) === digitsOf(current));
    return fields.map((field) => ({ specId: numberCell(id), isCurrent, field }));
  });
  return {
    items,
    rowOf: (item) => specRow(item, nameOf),
    notices: items.length === 0 ? ["This table is not partitioned."] : [],
  };
}

async function refs(send: Send, { of, type }: Extract<EditorCommand, { readonly name: "list-refs" }>) {
  const { metadata } = (await readTable(send, of, "refs")).table;
  const snapshots = byId(metadata.snapshots ?? []);
  const items = refsOf(metadata).filter(([, ref]) => type === undefined || ref.type === type);
  const none = type === undefined ? NO_REFS : `This table has no ${type}.`;
  return {
    items,
    rowOf: (each) => refRow(each, snapshots.get(digitsOf(each[1]["snapshot-id"]))),
    notices: items.length === 0 ? [none] : [],
  } satisfies Found<ReturnType<typeof refsOf>[number]>;
}

/** The entries of every summary, one after another. */
function* figuresOf(of: readonly Snapshot[]): Generator<readonly [string, string]> {
  for (const { summary = {} } of of) yield* Object.entries(summary);
}

async function snapshots(send: Send, of: Parts) {
  const { table, bytes } = await readTable(send, of, "all");
  const items = newestFirst(table.metadata.snapshots ?? []);
  const names = refNamesOf(table.metadata);
  return {
    items,
    rowOf: (each) => snapshotRow(each, names.get(digitsOf(each["snapshot-id"]))),
    notices: [
      ...(items.length === 0 ? [NO_SNAPSHOT] : []),
      ...(lacksOlder(items) ? [OLDER_GONE] : []),
      ...new Set([
        ...withheldOf("summary", figuresOf(items)),
        ...withheldLocations(items.map((each) => each["manifest-list"])),
      ]),
    ],
    weight: 2 * bytes,
  } satisfies Found<(typeof items)[number]>;
}

async function history(send: Send, of: Parts) {
  const { table, bytes } = await readTable(send, of, "all");
  const { metadata } = table;
  const kept = metadata.snapshots ?? [];
  const items = newestEntryFirst(metadata["snapshot-log"] ?? []);
  const bySnapshot = byId(kept);
  const isAncestor = ancestry(metadata);
  return {
    items,
    rowOf(entry) {
      const id = digitsOf(entry["snapshot-id"]);
      return historyRow(entry, bySnapshot.get(id), isAncestor(id));
    },
    notices: [...(items.length === 0 ? [NO_SNAPSHOT] : []), ...(lacksOlder(newestFirst(kept)) ? [OLDER_GONE] : [])],
    weight: 2 * bytes,
  } satisfies Found<(typeof items)[number]>;
}

function planOf(command: EditorCommand, scope: TreeScope): Plan {
  switch (command.name) {
    case "list":
      return plan(LIST_COLUMNS, (send) => list({ ...scope, send }, command.of));
    case "list-views":
      return plan(LIST_COLUMNS, async (send) => {
        const views = await objectsPart({ ...scope, send }, command.of, "view");
        if (views.names.length === 0) await requireNamespace(send, command.of);
        return listRows(scope, [views], "This namespace has no view that this sign-in may see.");
      });
    case "describe":
      return plan(DESCRIBE_COLUMNS, (send) => describe(send, command.of, command.entity));
    case "schema":
      return plan(SCHEMA_COLUMNS, (send) => schema(send, command));
    case "spec":
      return plan(SPEC_COLUMNS, (send) => spec(send, command.of));
    case "list-refs":
      return plan(REF_COLUMNS, (send) => refs(send, command));
    case "snapshots":
      return plan(SNAPSHOT_COLUMNS, (send) => snapshots(send, command.of));
    case "history":
      return plan(HISTORY_COLUMNS, (send) => history(send, command.of));
    case "properties get":
      return plan(PROPERTY_COLUMNS, (send) => properties(send, command));
  }
}

export async function runStatement(input: RunInput): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  const { statement, page, run } = input;
  try {
    const command = readCommand(statement);
    if ("refusal" in command) throw refusedBeforeSend(command.refusal);
    const { result, notices } = await pagedRead({ ...input, text: statement, ...planOf(command, input) });
    return {
      results: [result],
      warnings: notices.map((message) => ({ message })),
      pageApplied: !("unlimited" in page),
    };
  } catch (error) {
    // A read that began lets go of its run as it is closed.
    run.end();
    throw error;
  }
}
