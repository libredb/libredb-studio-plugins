/**
 * An object's source: the definition as the server writes it, and what the server's own tables hold of it as JSON. A
 * definition names no database, so by itself it does not make the object again where it was.
 */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { TdengineError } from "./errors";
import { nameValue, quotedName } from "./names";
import { countSubtables, describedOf, isAnswer, type ObjectPlace, placeOf, qualified, TAG } from "./objects";
import type { Read } from "./reads";

const MAX_SUBTABLES = 1_000;
const MAX_TAGS = 10_000;
const NO_DEFINITION = "The server keeps no definition of its own tables.";
const NOT_THERE = "The server's own tables no longer hold it: refresh the tree.";
/** A member of the server's tables that is a number of the inside and says nothing to a reader. */
const LEFT_OUT = "uid";

type Written = Pick<Extract<ObjectSourcePart, { text: string }>, "language" | "form" | "origin">;

const REGENERATED: Written = { language: "sql", form: "partial", origin: "regenerated" };
const RENDERED: Written = { language: "json", form: "partial", origin: "rendered" };

/** A value as JSON on one line, bytes as hexadecimal digits. */
function jsonOf(value: unknown): string {
  return JSON.stringify(value, (_, each: unknown) =>
    each instanceof Uint8Array ? Buffer.from(each).toString("hex") : each,
  );
}

function bounded(id: string, label: string, written: string, how: Written): ObjectSourcePart {
  const { text, truncated } = applySourceBound(written, SOURCE_CHARACTER_LIMIT);
  return { id, label, text, ...how, ...(truncated === undefined ? {} : { truncated }) };
}

function rendered(id: string, label: string, value: unknown): ObjectSourcePart {
  return bounded(id, label, indentedJson(JSON.parse(jsonOf(value))), RENDERED);
}

/** The one row of a statement as a record under the server's names, without what it holds no value for. */
async function recordOf(read: Read, sql: string): Promise<Readonly<Record<string, unknown>>> {
  const { columns, rows } = await read(sql, 1);
  const [row] = rows;
  if (row === undefined) throw new TdengineError("query", NOT_THERE);
  const members = columns.map((name, at) => [name, row[at]] as const);
  return Object.fromEntries(members.filter(([name, value]) => name !== LEFT_OUT && value !== null));
}

async function definition(read: Read, place: ObjectPlace): Promise<ObjectSourcePart> {
  const { rows } = await read(`SHOW CREATE TABLE ${qualified(place)}`, 1);
  const text = rows[0]?.[1];
  if (typeof text !== "string" || text === "") throw new TdengineError("query", NO_DEFINITION);
  return bounded("definition", "Definition", text, REGENERATED);
}

async function supertableState(read: Read, { database, name }: ObjectPlace): Promise<ObjectSourcePart> {
  const state = await recordOf(
    read,
    `SELECT * FROM information_schema.ins_stables WHERE db_name = ${nameValue(database)} AND stable_name = ${nameValue(name)}`,
  );
  const subtables = await countSubtables(read, database, name);
  return rendered("state", "State", { ...state, ...(subtables === undefined ? {} : { subtables }) });
}

async function tableState(read: Read, { database, name }: ObjectPlace): Promise<ObjectSourcePart> {
  const state = await recordOf(
    read,
    `SELECT * FROM information_schema.ins_tables WHERE db_name = ${nameValue(database)} AND table_name = ${nameValue(name)}`,
  );
  return rendered("state", "State", state);
}

/** The subtables of a supertable with their tags, one on a line. A tag is read by its place, whatever it is called. */
async function subtables(read: Read, place: ObjectPlace): Promise<ObjectSourcePart> {
  const tags = (await describedOf(read, place)).filter(({ note }) => note === TAG).map(({ name }) => name);
  const { rows } = await read(
    `SELECT TAGS ${["tbname", ...tags.map(quotedName)].join(", ")} FROM ${qualified(place)} LIMIT ${MAX_SUBTABLES + 1}`,
    MAX_SUBTABLES + 1,
  );
  const lines = rows
    .slice(0, MAX_SUBTABLES)
    .map(([subtable, ...values]) =>
      jsonOf({ subtable, tags: Object.fromEntries(tags.map((tag, at) => [tag, values[at]])) }),
    );
  const part = bounded("subtables", "Subtables", lines.length === 0 ? "[]" : `[\n${lines.join(",\n")}\n]`, RENDERED);
  if (rows.length <= MAX_SUBTABLES || "truncated" in part || !("text" in part)) return part;
  return { ...part, truncated: { limit: MAX_SUBTABLES, reason: "Only the first 1,000 subtables were read." } };
}

async function tagsOf(read: Read, { database, name }: ObjectPlace): Promise<ObjectSourcePart> {
  const { rows } = await read(
    `SELECT tag_name, tag_type, tag_value FROM information_schema.ins_tags WHERE db_name = ${nameValue(database)} AND table_name = ${nameValue(name)}`,
    MAX_TAGS,
  );
  return rendered(
    "tags",
    "Tags",
    rows.map(([tag, type, value]) => ({ name: tag, type, value })),
  );
}

/** The statement a stream or a topic was made with, as the server keeps it. */
async function stored(read: Read, sql: string, form: "complete" | "partial"): Promise<ObjectSourcePart> {
  const { sql: text } = await recordOf(read, sql);
  if (typeof text !== "string" || text === "") throw new TdengineError("query", NOT_THERE);
  return bounded("definition", "Definition", text, { language: "sql", form, origin: "stored" });
}

type Part = readonly [id: string, label: string, read: (read: Read, place: ObjectPlace) => Promise<ObjectSourcePart>];

const whereStream = ({ database, name }: ObjectPlace): string =>
  `FROM information_schema.ins_streams WHERE db_name = ${nameValue(database)} AND stream_name = ${nameValue(name)}`;

const PARTS: ReadonlyMap<string, readonly [Part, ...Part[]]> = new Map<string, readonly [Part, ...Part[]]>([
  [
    "supertable",
    [
      ["definition", "Definition", definition],
      ["state", "State", supertableState],
      ["subtables", "Subtables", subtables],
    ],
  ],
  [
    "subtable",
    [
      ["definition", "Definition", definition],
      ["tags", "Tags", tagsOf],
      ["state", "State", tableState],
    ],
  ],
  [
    "table",
    [
      ["definition", "Definition", definition],
      ["state", "State", tableState],
    ],
  ],
  [
    "stream",
    [
      ["definition", "Definition", (read, place) => stored(read, `SELECT sql ${whereStream(place)}`, "complete")],
      [
        "state",
        "State",
        async (read, place) =>
          rendered(
            "state",
            "State",
            await recordOf(read, `SELECT \`status\`, message, create_time ${whereStream(place)}`),
          ),
      ],
    ],
  ],
  [
    "topic",
    [
      [
        "definition",
        "Definition",
        // The column this comes from may cut a long statement.
        (read, { database, name }) =>
          stored(
            read,
            `SELECT sql FROM information_schema.ins_topics WHERE db_name = ${nameValue(database)} AND topic_name = ${nameValue(name)}`,
            "partial",
          ),
      ],
    ],
  ],
]);

/** One part, or why the server does not give it. */
async function partOf(read: Read, place: ObjectPlace, [id, label, readPart]: Part): Promise<ObjectSourcePart> {
  try {
    return await readPart(read, place);
  } catch (error) {
    if (!isAnswer(error)) throw error;
    return { id, label, unavailable: error.message };
  }
}

export async function readSource(read: Read, path: readonly string[], kind: string): Promise<ObjectSourceDocument> {
  const place = placeOf(path);
  const [first, ...others] = PARTS.get(kind) ?? PARTS.get("table")!;
  const parts: [ObjectSourcePart, ...ObjectSourcePart[]] = [await partOf(read, place, first)];
  for (const part of others) parts.push(await partOf(read, place, part));
  return { path, kind, parts };
}
