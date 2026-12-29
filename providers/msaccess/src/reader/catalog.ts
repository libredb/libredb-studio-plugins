/**
 * What the file says of itself: its tables, the links to tables of other files and servers, the columns of a table and
 * its relationships. Of a link only the name, the kind and the name of the other table are read: where it leads, and
 * the text it signs in with, stay in the file.
 */
import type MDBReader from "mdb-reader";
import type { Table } from "mdb-reader";
import { DESCRIPTIONS_BYTES, LISTED_TABLES } from "../limits";
import type { Answered, Description, Reference } from "../messages";
import { failureOf } from "./database";
import { ReaderFailure } from "./failure";
import { columnsByName } from "./rows";
import { typeOf } from "./values";

const isSystemName = (name: string): boolean => /^msys/i.test(name);

/** The records of a system table, the values of `names` in their order. */
function* systemRows(reader: MDBReader, table: string, names: readonly string[]): Generator<readonly unknown[]> {
  for (const read of reader.getTable(table).records(names)) yield names.map((_, at) => read(at));
}

export const tableNames = (reader: MDBReader): readonly string[] =>
  reader.getTableNames().filter((name) => !isSystemName(name));

export interface Link {
  readonly name: string;
  readonly kind: "file" | "odbc";
  readonly table: string | null;
}

/** The types of a link in MSysObjects. */
const LINKS: ReadonlyMap<unknown, Link["kind"]> = new Map([
  [4, "odbc"],
  [6, "file"],
] as const);

export function linksOf(reader: MDBReader): readonly Link[] {
  const links: Link[] = [];
  for (const [name, type, table] of systemRows(reader, "MSysObjects", ["Name", "Type", "ForeignName"])) {
    const kind = LINKS.get(type);
    if (kind !== undefined) links.push({ name: String(name), kind, table: typeof table === "string" ? table : null });
  }
  return links;
}

export function linkOf(reader: MDBReader, name: string): Answered<"linked"> {
  const link = linksOf(reader).find((each) => each.name === name);
  if (link === undefined) throw new ReaderFailure("no-link");
  return { kind: link.kind, table: link.table };
}

/** The table a request names, which is one the tree shows. */
export function tableOf(reader: MDBReader, name: string): Table {
  if (isSystemName(name)) throw new ReaderFailure("system-table");
  if (tableNames(reader).includes(name)) return reader.getTable(name);
  throw new ReaderFailure(linksOf(reader).some((link) => link.name === name) ? "linked-table" : "no-table");
}

/** The work on one table, or undefined where its definition is damaged. */
function sound<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch (error) {
    const { code } = failureOf(error);
    if (code === "damaged" || code === "column-type") return undefined;
    throw error;
  }
}

export function listTables(reader: MDBReader): Answered<"tables"> {
  const names = tableNames(reader);
  const links = linksOf(reader);
  return {
    tables: names.slice(0, LISTED_TABLES).map((name) => {
      const rows = sound(() => {
        const table = reader.getTable(name);
        table.getColumns();
        return table.rowCount;
      });
      return rows === undefined ? { name } : { name, rows };
    }),
    tableCount: names.length,
    linked: links.slice(0, LISTED_TABLES).map(({ name }) => name),
    linkedCount: links.length,
  };
}

const RELATIONSHIPS = "MSysRelationships";
const RELATIONSHIP_COLUMNS = [
  "szRelationship",
  "icolumn",
  "szObject",
  "szColumn",
  "szReferencedObject",
  "szReferencedColumn",
];

/** The relationships of the file by the table that refers to another, those Access does not enforce among them. */
function referencesOf(reader: MDBReader): ReadonlyMap<string, readonly Reference[]> {
  if (!reader.getTableNames({ normalTables: false, systemTables: true }).includes(RELATIONSHIPS)) return new Map();
  const rows = [...systemRows(reader, RELATIONSHIPS, RELATIONSHIP_COLUMNS)].map(([relationship, at, ...names]) => {
    const [object, column, table, referenced] = names.map(String);
    return {
      relationship: String(relationship),
      at: Number(at),
      object: object!,
      column: column!,
      table: table!,
      referenced: referenced!,
    };
  });
  rows.sort((a, b) => (a.relationship < b.relationship ? -1 : a.relationship > b.relationship ? 1 : a.at - b.at));
  const byTable = new Map<string, Reference[]>();
  for (const { object, column, table, referenced } of rows) {
    const references = byTable.get(object) ?? [];
    references.push({ column, table, referenced });
    byTable.set(object, references);
  }
  return byTable;
}

function describe(
  reader: MDBReader,
  name: string,
  references: ReadonlyMap<string, readonly Reference[]>,
  is97: boolean,
): Description {
  const all = reader.getTable(name).getColumns();
  const read = new Set(columnsByName(all).values());
  return {
    name,
    columns: all.map((column) => ({
      name: column.name,
      type: typeOf(column, is97),
      nullable: column.nullable,
      readable: read.has(column),
    })),
    references: references.get(name) ?? [],
  };
}

export function describeTable(reader: MDBReader, name: string, is97: boolean): Answered<"describe"> {
  tableOf(reader, name);
  return { details: [describe(reader, name, referencesOf(reader), is97)], left: 0, damaged: 0 };
}

/** The descriptions of the first `most` tables, fewer where they would take more than one call may answer. */
export function describeTables(reader: MDBReader, most: number, is97: boolean): Answered<"describe"> {
  const names = tableNames(reader);
  const references = referencesOf(reader);
  const details: Description[] = [];
  let damaged = 0;
  let bytes = 0;
  let at = 0;
  for (; at < names.length && at < most; at += 1) {
    const detail = sound(() => describe(reader, names[at]!, references, is97));
    if (detail === undefined) {
      damaged += 1;
      continue;
    }
    bytes += Buffer.byteLength(JSON.stringify(detail));
    if (bytes > DESCRIPTIONS_BYTES) break;
    details.push(detail);
  }
  return { details, left: names.length - at, damaged };
}
