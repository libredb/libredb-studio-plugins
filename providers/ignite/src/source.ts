/**
 * An object's source. The server writes no statement a table could be made with, so a table shows what the server's own
 * views hold of it as JSON; a view shows its query as the server keeps it.
 */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { columnsOf, indexesOf, isAnswer, type ObjectPlace, placeOf } from "./catalog";
import { IgniteError } from "./errors";
import { nameValue } from "./names";
import type { Read } from "./reads";

const NOT_THERE = "The server's own views no longer hold it: refresh the tree.";

/** What a table's cache was configured with, of the many members the server lists. */
const CACHE_MEMBERS: ReadonlySet<string> = new Set([
  "CACHE_GROUP_NAME",
  "CACHE_MODE",
  "ATOMICITY_MODE",
  "BACKUPS",
  "WRITE_SYNCHRONIZATION_MODE",
  "DATA_REGION_NAME",
  "EXPIRY_POLICY_FACTORY",
]);

type Written = Pick<Extract<ObjectSourcePart, { text: string }>, "language" | "form" | "origin">;

const STORED: Written = { language: "sql", form: "partial", origin: "stored" };
const RENDERED: Written = { language: "json", form: "partial", origin: "rendered" };

function bounded(id: string, label: string, written: string, how: Written): ObjectSourcePart {
  const { text, truncated } = applySourceBound(written, SOURCE_CHARACTER_LIMIT);
  return { id, label, text, ...how, ...(truncated === undefined ? {} : { truncated }) };
}

/** The one row of a statement under the server's names, without what it holds no value for. */
async function recordOf(read: Read, sql: string): Promise<Readonly<Record<string, unknown>>> {
  const { columns, rows } = await read(sql, 1);
  const [row] = rows;
  if (row === undefined) throw new IgniteError("query", NOT_THERE);
  return Object.fromEntries(columns.map((name, at) => [name, row[at]]).filter(([, value]) => value !== null));
}

async function tableState(read: Read, { schema, name }: ObjectPlace): Promise<ObjectSourcePart> {
  const table = await recordOf(
    read,
    `SELECT * FROM SYS.TABLES WHERE SCHEMA_NAME = ${nameValue(schema)} AND TABLE_NAME = ${nameValue(name)}`,
  );
  const cache = await recordOf(
    read,
    `SELECT * FROM SYS.CACHES WHERE CACHE_NAME = ${nameValue(String(table.CACHE_NAME))}`,
  );
  const members = Object.fromEntries(Object.entries(cache).filter(([member]) => CACHE_MEMBERS.has(member)));
  return bounded("state", "State", indentedJson({ ...table, cache: members } as never), RENDERED);
}

async function tableStructure(read: Read, place: ObjectPlace, version: string | undefined): Promise<ObjectSourcePart> {
  const columns = await columnsOf(read, place, "table", version);
  const indexes = await indexesOf(read, place);
  return bounded("structure", "Columns and indexes", indentedJson({ columns, indexes } as never), RENDERED);
}

async function viewDefinition(read: Read, { schema, name }: ObjectPlace): Promise<ObjectSourcePart> {
  const view = await recordOf(
    read,
    `SELECT * FROM SYS.VIEWS WHERE "SCHEMA" = ${nameValue(schema)} AND NAME = ${nameValue(name)}`,
  );
  // A view of the server's own has a sentence about it and no query.
  return typeof view.SQL === "string"
    ? bounded("definition", "Definition", view.SQL, STORED)
    : bounded("definition", "Description", indentedJson(view as never), RENDERED);
}

type ReadPart = (read: Read, place: ObjectPlace, version: string | undefined) => Promise<ObjectSourcePart>;
type Part = readonly [id: string, label: string, read: ReadPart];

const TABLE: readonly [Part, ...Part[]] = [
  ["state", "State", tableState],
  ["structure", "Columns and indexes", tableStructure],
];
const VIEW: readonly [Part, ...Part[]] = [["definition", "Definition", viewDefinition]];

/** One part, or why the server does not give it. */
async function partOf(
  read: Read,
  place: ObjectPlace,
  version: string | undefined,
  [id, label, readPart]: Part,
): Promise<ObjectSourcePart> {
  try {
    return await readPart(read, place, version);
  } catch (error) {
    if (!isAnswer(error)) throw error;
    return { id, label, unavailable: error.message };
  }
}

export async function readSource(
  read: Read,
  path: readonly string[],
  kind: string,
  version?: string,
): Promise<ObjectSourceDocument> {
  const place = placeOf(path);
  const [first, ...others] = kind === "view" ? VIEW : TABLE;
  const parts: [ObjectSourcePart, ...ObjectSourcePart[]] = [await partOf(read, place, version, first)];
  for (const part of others) parts.push(await partOf(read, place, version, part));
  return { path, kind, parts };
}
