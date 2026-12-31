/**
 * The tree: the tables of the file and its links to tables of others, at the root, for a file has no level above them.
 * A link is a name with a source document that says what kind it is. Where it leads is not read.
 */
import {
  type CallContext,
  type DatabaseObject,
  indentedJson,
  type KindCount,
  type ObjectDetail,
  type ObjectDetailBatch,
  type ObjectSourceDocument,
  type TreeDescribeManyRequest,
} from "@libredb/provider-sdk/calls";
import { refusedBeforeSend } from "./errors";
import { DESCRIPTIONS_BYTES, LISTED_TABLES } from "./limits";
import type { Description } from "./messages";
import type { Readers } from "./readers";

const NO_INDEXES = "The primary key and the indexes of an Access file are not read in this version.";
const figure = (count: number): string => count.toLocaleString("en-US");

/** The name of an object at the root. */
function nameOf(path: readonly string[]): string {
  const [name, ...rest] = path;
  if (name === undefined || rest.length > 0)
    throw refusedBeforeSend("An object of an Access file is named by its name.");
  return name;
}

function requireRoot(container: readonly string[]): void {
  if (container.length > 0) throw refusedBeforeSend("An Access file has no level above its tables.");
}

const countOf = (listed: number, count: number): KindCount =>
  listed === count ? { count } : { count: listed, sampledFrom: `the first ${figure(listed)} of ${figure(count)}` };

export async function countObjects(
  readers: Readers,
  ctx: CallContext,
  container: readonly string[],
): Promise<Readonly<Record<string, KindCount>>> {
  requireRoot(container);
  const { tables, linked } = await readers.look(ctx, { op: "open" });
  return {
    table: countOf(Math.min(tables, LISTED_TABLES), tables),
    linked: countOf(Math.min(linked, LISTED_TABLES), linked),
  };
}

export async function listObjects(
  readers: Readers,
  ctx: CallContext,
  container: readonly string[],
  kind: string,
): Promise<readonly DatabaseObject[]> {
  requireRoot(container);
  const { tables, linked } = await readers.look(ctx, { op: "tables" });
  if (kind === "linked") return linked.map((name) => ({ path: [name], name, kind }));
  return tables.map(({ name, rows }) => ({
    path: [name],
    name,
    kind,
    ...(rows === undefined ? { status: "damaged" } : { rowCount: rows }),
  }));
}

function detailOf({ name, columns, references }: Description): ObjectDetail {
  return {
    path: [name],
    columns: columns.map(({ readable, ...column }) => ({
      ...column,
      isPrimary: false,
      ...(readable ? {} : { projectable: false }),
    })),
    indexes: { unavailable: NO_INDEXES },
    foreignKeys: references.map(({ column, table, referenced }) => ({
      columnName: column,
      referencedTable: table,
      referencedPath: [table],
      referencedColumn: referenced,
    })),
  };
}

/** A link has no columns to show, since what it leads to is not opened. */
const linkDetail = (path: readonly string[]): ObjectDetail => ({ path, columns: [], indexes: [], foreignKeys: [] });

export async function describeOne(
  readers: Readers,
  ctx: CallContext,
  path: readonly string[],
  kind: string,
): Promise<ObjectDetail> {
  const table = nameOf(path);
  if (kind === "linked") return linkDetail(path);
  const { details } = await readers.look(ctx, { op: "describe", table });
  return detailOf(details[0]!);
}

export async function describeAll(
  readers: Readers,
  ctx: CallContext,
  { container, kind, limit }: TreeDescribeManyRequest,
): Promise<ObjectDetailBatch> {
  requireRoot(container);
  if (kind === "linked") return { details: [] };
  const most = Math.min(limit ?? LISTED_TABLES, LISTED_TABLES);
  const { details, left, damaged } = await readers.look(ctx, { op: "describe", most });
  const reasons = [
    ...(damaged === 0
      ? []
      : [`${figure(damaged)} of the tables cannot be described, for their definitions are damaged`]),
    ...(left === 0
      ? []
      : [
          `${figure(left)} tables are left out, for one answer describes at most ${figure(most)} tables and takes at most ${DESCRIPTIONS_BYTES / 1024 / 1024} MiB`,
        ]),
  ];
  return {
    details: details.map(detailOf),
    ...(reasons.length === 0 ? {} : { truncated: { limit: most, reason: `${reasons.join("; ")}.` } }),
  };
}

const LINK_KINDS = { file: "Access file or other file", odbc: "ODBC" } as const;

export async function readSource(
  readers: Readers,
  ctx: CallContext,
  path: readonly string[],
  kind: string,
): Promise<ObjectSourceDocument> {
  const name = nameOf(path);
  if (kind !== "linked") throw refusedBeforeSend("A table of an Access file has no source text.");
  const link = await readers.look(ctx, { op: "linked", name });
  const text = indentedJson({ name, kind: LINK_KINDS[link.kind], table: link.table });
  return {
    path,
    kind,
    parts: [{ id: "link", label: "Link", text, language: "json", form: "complete", origin: "rendered" }],
  };
}
