/**
 * An object's source: the statement the server writes for it, what the server states of it, and the partitions of what
 * is stored. A table's statement is shown as the server writes it, so it is not marked complete.
 */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { ask, figureOf, type JsonObject } from "./answer";
import type { Send } from "./client";
import { isRefusal, notQuestdb, QuestdbError } from "./errors";
import { asIdentifier, asText, nameOf } from "./names";
import { type Kind, KINDS, tableColumns } from "./objects";

const MAX_PARTITIONS = 1_000;
const TOO_MANY_PARTITIONS = "Only the first 1,000 partitions were read.";
const NO_SUCH_OBJECT = "This server has no table or view of this name.";

const TABLE_MEMBERS = [
  "designatedTimestamp",
  "partitionBy",
  "walEnabled",
  "dedup",
  "maxUncommittedRows",
  "o3MaxLag",
  "table_suspended",
  "table_row_count",
  "table_min_timestamp",
  "table_max_timestamp",
  "table_last_write_timestamp",
  "wal_pending_row_count",
] as const;
const WAL_MEMBERS = ["writerTxn", "sequencerTxn", "errorTag", "errorMessage"] as const;
const VIEW_MEMBERS: Readonly<Record<Exclude<Kind, "table">, readonly string[]>> = Object.freeze({
  view: ["view_status", "invalidation_reason"],
  materialized_view: [
    "base_table_name",
    "refresh_type",
    "view_status",
    "invalidation_reason",
    "last_refresh_start_timestamp",
    "last_refresh_finish_timestamp",
  ],
  live_view: [
    "base_table_name",
    "view_status",
    "invalidation_reason",
    "flush_every_interval",
    "flush_every_interval_unit",
  ],
});

/** The members of `row` that hold something, in the order of `names`. */
function picked(row: JsonObject | undefined, names: readonly string[]): JsonObject {
  return Object.fromEntries(
    names.flatMap((name) => {
      const value = row?.[name] ?? "";
      return value === "" ? [] : [[name, value] as const];
    }),
  );
}

type Shape = Pick<Extract<ObjectSourcePart, { readonly text: string }>, "language" | "form" | "origin">;
const RENDERED: Shape = { language: "json", form: "partial", origin: "rendered" };

/** A part whose text is within the bound. `short` says why the text itself holds less than there is. */
function part(
  [id, label]: readonly [string, string],
  whole: string,
  shape: Shape,
  short?: { readonly limit: number; readonly reason: string },
): ObjectSourcePart {
  const { text, truncated = short } = applySourceBound(whole, SOURCE_CHARACTER_LIMIT);
  return { id, label, text, ...shape, ...(truncated === undefined ? {} : { truncated }) };
}

/** The part `read` answers, or the server's refusal of it in its place. */
async function orRefused(
  [id, label]: readonly [string, string],
  read: () => Promise<ObjectSourcePart>,
): Promise<ObjectSourcePart> {
  try {
    return await read();
  } catch (error) {
    if (!isRefusal(error)) throw error;
    return { id, label, unavailable: error.message };
  }
}

const DEFINITION = ["definition", "Definition"] as const;
const STATE = ["state", "State"] as const;
const PARTITIONS = ["partitions", "Partitions"] as const;

async function definition(send: Send, name: string, kind: Kind): Promise<ObjectSourcePart> {
  const [row] = await ask(send, `SHOW CREATE ${KINDS[kind].words} ${asIdentifier(name)}`);
  if (typeof row?.ddl !== "string") throw notQuestdb();
  const form = kind === "table" ? "partial" : "complete";
  return part(DEFINITION, row.ddl, { language: "sql", form, origin: "regenerated" });
}

async function state(send: Send, name: string, kind: Kind): Promise<ObjectSourcePart> {
  const rowOf = async (from: string, column: string): Promise<JsonObject | undefined> =>
    (await ask(send, `SELECT * FROM ${from} WHERE ${column} = ${asText(name)}`))[0];
  const table = await rowOf("tables()", "table_name");
  if (table === undefined) throw new QuestdbError("query", NO_SUCH_OBJECT);
  const { states } = KINDS[kind];
  const [columns, wal, view] = await Promise.all([
    tableColumns(send, name),
    kind !== "view" && table.walEnabled === true ? rowOf("wal_tables()", "name") : undefined,
    states === undefined ? undefined : rowOf(states, "view_name"),
  ]);
  const upsertKeys = columns.filter(({ upsertKey }) => upsertKey === true).map(({ column }) => column);
  const symbols = columns
    .filter(({ type }) => type === "SYMBOL")
    .map(({ column, symbolCapacity }) => ({ name: column, symbolCapacity }));
  const json = indentedJson({
    ...(kind === "table" ? {} : picked(view, VIEW_MEMBERS[kind])),
    // A view stores nothing of its own.
    ...(kind === "view" ? {} : picked(table, TABLE_MEMBERS)),
    ...((figureOf(table.ttlValue) ?? 0) > 0 ? picked(table, ["ttlValue", "ttlUnit"]) : {}),
    ...(wal === undefined ? {} : { wal: picked(wal, WAL_MEMBERS) }),
    ...(upsertKeys.length === 0 ? {} : { upsertKeys }),
    ...(symbols.length === 0 || kind === "view" ? {} : { symbols }),
  });
  return part(STATE, json, RENDERED);
}

async function partitions(send: Send, name: string): Promise<ObjectSourcePart> {
  const rows = await ask(
    send,
    `SELECT name, minTimestamp, maxTimestamp, numRows, diskSize, readOnly, active, attached, isParquet FROM table_partitions(${asText(name)}) LIMIT ${MAX_PARTITIONS + 1}`,
  );
  const lines = rows.slice(0, MAX_PARTITIONS).map((row) => `  ${JSON.stringify(row)}`);
  const short = rows.length > MAX_PARTITIONS ? { limit: MAX_PARTITIONS, reason: TOO_MANY_PARTITIONS } : undefined;
  return part(PARTITIONS, lines.length === 0 ? "[]" : `[\n${lines.join(",\n")}\n]`, RENDERED, short);
}

export async function readSource(send: Send, path: readonly string[], kind: Kind): Promise<ObjectSourceDocument> {
  const name = nameOf(path);
  const [first, ...rest] = await Promise.all([
    orRefused(DEFINITION, () => definition(send, name, kind)),
    orRefused(STATE, () => state(send, name, kind)),
    ...(kind === "view" ? [] : [orRefused(PARTITIONS, () => partitions(send, name))]),
  ]);
  return { path, kind, parts: [first, ...rest] };
}
