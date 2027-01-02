/** An object's source: the statement that creates it, and of a table what its shards and its partitions are. */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { ask, type JsonObject } from "./answer";
import type { Send } from "./client";
import { CratedbError, isOutOfSight, isRefusal, notCratedb } from "./errors";
import { asIdentifier } from "./names";
import { type Kind, placeOf } from "./objects";

const MAX_PARTITIONS = 1_000;
const NO_VIEW = "The server has no view of this name, or this user has no right to it.";

type Shape = Pick<Extract<ObjectSourcePart, { readonly text: string }>, "language" | "form" | "origin">;
type Title = readonly [id: string, label: string];

const DEFINITION: Title = ["definition", "Definition"];
const STORAGE: Title = ["storage", "Storage"];
const PARTITIONS: Title = ["partitions", "Partitions"];
const RENDERED: Shape = { language: "json", form: "partial", origin: "rendered" };

/** A part whose text is within the bound. `short` says why the text itself holds less than there is. */
function part(
  [id, label]: Title,
  whole: string,
  shape: Shape,
  short?: { readonly limit: number; readonly reason: string },
): ObjectSourcePart {
  const { text, truncated = short } = applySourceBound(whole, SOURCE_CHARACTER_LIMIT);
  return { id, label, text, ...shape, ...(truncated === undefined ? {} : { truncated }) };
}

async function definitionOf(send: Send, place: readonly [string, string], kind: Kind): Promise<ObjectSourcePart> {
  const isView = kind === "view";
  const rows = isView
    ? await ask(
        send,
        "SELECT view_definition AS text FROM information_schema.views WHERE table_schema = ? AND table_name = ?",
        place,
      )
    : await ask(send, `SHOW CREATE TABLE ${place.map(asIdentifier).join(".")}`);
  const [text] = Object.values(rows[0] ?? {});
  if (isView && rows.length === 0) throw new CratedbError("query", NO_VIEW);
  if (typeof text !== "string") throw notCratedb();
  // The server keeps the query of a view, and writes the others from what it stores.
  return isView
    ? part(DEFINITION, text, { language: "sql", form: "partial", origin: "stored" })
    : part(DEFINITION, text, { language: "sql", form: "complete", origin: "regenerated" });
}

/** The definition, or in its place why there is none: the server writes none for a closed table or one of its own. */
async function definition(send: Send, place: readonly [string, string], kind: Kind): Promise<ObjectSourcePart> {
  try {
    return await definitionOf(send, place, kind);
  } catch (error) {
    if (!isRefusal(error)) throw error;
    const [id, label] = DEFINITION;
    return { id, label, unavailable: error.message };
  }
}

/** What the shards of a table hold, or nothing for one without a shard or that this user may not see. */
async function storage(send: Send, place: readonly [string, string]): Promise<readonly ObjectSourcePart[]> {
  try {
    const [row] = await ask(
      send,
      `SELECT sum(num_docs) FILTER (WHERE "primary") AS rows, sum(size) AS bytes, count(*) AS shards, count(*) FILTER (WHERE state <> 'STARTED') AS shards_not_started FROM sys.shards WHERE schema_name = ? AND table_name = ?`,
      place,
    );
    return row === undefined || row.shards === 0 ? [] : [part(STORAGE, indentedJson(row), RENDERED)];
  } catch (error) {
    if (isOutOfSight(error)) return [];
    throw error;
  }
}

/** The partitions of a table, one on a line, or nothing for a table without any. */
async function partitions(send: Send, place: readonly [string, string]): Promise<readonly ObjectSourcePart[]> {
  const rows = await ask(
    send,
    `SELECT partition_ident, "values", closed, number_of_shards, number_of_replicas FROM information_schema.table_partitions WHERE table_schema = ? AND table_name = ? ORDER BY partition_ident LIMIT ${MAX_PARTITIONS + 1}`,
    place,
  );
  if (rows.length === 0) return [];
  const written = rows.slice(0, MAX_PARTITIONS).map((row: JsonObject) => `  ${JSON.stringify(row)}`);
  const reason = `Only the first ${MAX_PARTITIONS.toLocaleString("en-US")} partitions were read.`;
  const short = rows.length > MAX_PARTITIONS ? { limit: MAX_PARTITIONS, reason } : undefined;
  return [part(PARTITIONS, `[\n${written.join(",\n")}\n]`, RENDERED, short)];
}

export async function readSource(send: Send, path: readonly string[], kind: Kind): Promise<ObjectSourceDocument> {
  const place = placeOf(path);
  const isTable = kind === "table";
  const [first, ...rest] = await Promise.all([
    definition(send, place, kind),
    isTable ? storage(send, place) : [],
    isTable ? partitions(send, place) : [],
  ]);
  return { path, kind, parts: [first, ...rest.flat()] };
}
