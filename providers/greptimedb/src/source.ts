/**
 * An object's source: the statement that creates it, and what the server states of it: a table's partitions and the
 * regions that store it among that.
 */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { ask, type JsonObject, tableOf } from "./answer";
import type { Send } from "./client";
import { GreptimedbError, isRefusal, notGreptimedb } from "./errors";
import { asIdentifier, asText } from "./names";
import { type Kind, placeOf } from "./objects";

const MAX_LINES = 1_000;

type Shape = Pick<Extract<ObjectSourcePart, { readonly text: string }>, "language" | "form" | "origin">;
type Title = readonly [id: string, label: string];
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

/** The part `read` answers, or in its place why there is none: the server refused it, or a flow's name is not asked for. */
async function orRefused(
  [id, label]: Title,
  read: () => Promise<ObjectSourcePart | undefined>,
): Promise<readonly ObjectSourcePart[]> {
  try {
    const found = await read();
    return found === undefined ? [] : [found];
  } catch (error) {
    if (!isRefusal(error) && !(error instanceof GreptimedbError && error.kind === "refused-before-send")) throw error;
    return [{ id, label, unavailable: error.message }];
  }
}

/** The members of `row` that hold something. */
const filled = (row: JsonObject): JsonObject =>
  Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null && value !== ""));

const DEFINITION: Title = ["definition", "Definition"];
const STATE: Title = ["state", "State"];
const PARTITIONS: Title = ["partitions", "Partitions"];
const REGIONS: Title = ["regions", "Regions"];

async function definition(send: Send, [database, name]: readonly [string, string], kind: Kind) {
  // The server knows a flow by its name alone.
  const named = kind === "flow" ? asIdentifier(name) : `${asIdentifier(database)}.${asIdentifier(name)}`;
  const { rows } = tableOf(await send({ sql: `SHOW CREATE ${kind.toUpperCase()} ${named}` }));
  const text = rows[0]?.[1];
  if (typeof text !== "string") throw notGreptimedb();
  // The server keeps the statement of a view, and writes the others from what it stores.
  return part(DEFINITION, text, {
    language: "sql",
    form: "complete",
    origin: kind === "view" ? "stored" : "regenerated",
  });
}

async function state(send: Send, sql: string) {
  const [row] = await ask(send, sql);
  return row === undefined ? undefined : part(STATE, indentedJson(filled(row)), RENDERED);
}

/** A list with one row on a line, or undefined where it has fewer than `least`. */
async function lines(send: Send, title: Title, least: number, sql: string) {
  const rows = await ask(send, sql);
  if (rows.length < least) return undefined;
  const written = rows.slice(0, MAX_LINES).map((row) => `  ${JSON.stringify(filled(row))}`);
  const reason = `Only the first ${MAX_LINES.toLocaleString("en-US")} ${title[0]} were read.`;
  return part(
    title,
    `[\n${written.join(",\n")}\n]`,
    RENDERED,
    rows.length > MAX_LINES ? { limit: MAX_LINES, reason } : undefined,
  );
}

const TABLE_STATE =
  "SELECT table_id, table_type, engine, create_options, table_comment, create_time FROM information_schema.tables";
const FLOW_STATE =
  "SELECT flow_id, state_size, comment, expire_after, source_table_names, sink_table_name, options, created_time, updated_time, last_execution_time FROM information_schema.flows";
const PARTITION_ROWS =
  "SELECT partition_name, partition_expression, partition_description, greptime_partition_id FROM information_schema.partitions";
const REGION_ROWS =
  "SELECT s.region_id, s.region_rows, s.disk_size, s.memtable_size, s.sst_num, s.sst_size, s.index_size, s.region_role FROM information_schema.region_statistics s JOIN information_schema.tables t ON s.table_id = t.table_id";

export async function readSource(send: Send, path: readonly string[], kind: Kind): Promise<ObjectSourceDocument> {
  const place = placeOf(path);
  const [database, name] = place;
  const where = (prefix = ""): string =>
    `WHERE ${prefix}table_schema = ${asText(database)} AND ${prefix}table_name = ${asText(name)}`;
  const [[first], ...rest] = await Promise.all([
    orRefused(DEFINITION, () => definition(send, place, kind)),
    orRefused(STATE, async () =>
      state(send, kind === "flow" ? `${FLOW_STATE} WHERE flow_name = ${asText(name)}` : `${TABLE_STATE} ${where()}`),
    ),
    ...(kind === "table"
      ? [
          orRefused(PARTITIONS, () =>
            // A table that is not divided has one.
            lines(
              send,
              PARTITIONS,
              2,
              `${PARTITION_ROWS} ${where()} ORDER BY partition_ordinal_position LIMIT ${MAX_LINES + 1}`,
            ),
          ),
          orRefused(REGIONS, () =>
            lines(send, REGIONS, 1, `${REGION_ROWS} ${where("t.")} ORDER BY s.region_id LIMIT ${MAX_LINES + 1}`),
          ),
        ]
      : []),
  ]);
  return { path, kind, parts: [first as ObjectSourcePart, ...rest.flat()] };
}
