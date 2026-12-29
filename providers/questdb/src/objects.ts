/**
 * The object tree: a QuestDB server holds one database, so its tables and views stand at the root. One statement
 * lists them all with what each is, and the columns come from a function of the server's for each.
 */
import type {
  ColumnSchema,
  DatabaseObject,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
} from "@libredb/provider-sdk/calls";
import { ask, figureOf, type JsonObject } from "./answer";
import { TotalPassedError } from "./answer-total";
import type { Send } from "./client";
import { isRefusal, QuestdbError, whereAnswered } from "./errors";
import { asText, nameOf } from "./names";

/** Each kind's letter in the server's list, its words in `SHOW CREATE`, and the function that knows its state. */
export const KINDS = Object.freeze({
  table: { letter: "T", words: "TABLE", states: undefined },
  view: { letter: "V", words: "VIEW", states: "views()" },
  materialized_view: { letter: "M", words: "MATERIALIZED VIEW", states: "materialized_views()" },
  live_view: { letter: "L", words: "LIVE VIEW", states: "live_views()" },
} as const);
export type Kind = keyof typeof KINDS;

/** The kind the tree asks for, which Studio takes from the manifest. */
export function kindOf(kind: string): Kind {
  if (!Object.hasOwn(KINDS, kind)) throw new TypeError(`no kind of the manifest: ${kind}`);
  return kind as Kind;
}

const MAX_OBJECTS = 10_000;
const MAX_COLUMNS = 10_000;
const TOO_MANY = "This server has more than 10,000 tables and views, more than the tree lists.";
const TOO_MANY_COLUMNS = "This table has more than 10,000 columns, more than the tree lists.";
const MAX_DESCRIBED = 200;
const DESCRIBED_AT_ONCE = 4;

/** The types that have no null: a missing value of one is false or 0. */
const NEVER_NULL = new Set(["BOOLEAN", "BYTE", "SHORT"]);

async function relations(send: Send): Promise<readonly (JsonObject & { readonly table_name: string })[]> {
  const rows = await ask(
    send,
    `SELECT table_name, table_type, table_row_count, table_suspended FROM tables() ORDER BY table_name LIMIT ${MAX_OBJECTS + 1}`,
  );
  if (rows.length > MAX_OBJECTS) throw new QuestdbError("byte-budget-refusal", TOO_MANY);
  return rows.filter((row): row is JsonObject & { table_name: string } => typeof row.table_name === "string");
}

export async function countObjects(send: Send): Promise<Readonly<Record<string, KindCount>>> {
  const count = async (): Promise<(letter: string) => KindCount> => {
    try {
      const found = await relations(send);
      return (letter) => ({ count: found.filter(({ table_type: type }) => type === letter).length });
    } catch (error) {
      if (!(error instanceof QuestdbError) || error.kind !== "byte-budget-refusal") throw error;
      return () => ({ unavailable: error.message });
    }
  };
  const of = await count();
  return Object.fromEntries(Object.entries(KINDS).map(([kind, { letter }]) => [kind, of(letter)]));
}

/** The server's word for each view that is not valid. A server that refuses to say leaves them without one. */
async function statesOf(send: Send, kind: Kind): Promise<ReadonlyMap<unknown, string>> {
  const { states } = KINDS[kind];
  if (states === undefined) return new Map();
  const rows = await whereAnswered(
    ask(send, `SELECT view_name, view_status FROM ${states} WHERE view_status != 'valid' LIMIT ${MAX_OBJECTS + 1}`),
  );
  return new Map(
    rows?.flatMap(({ view_name: name, view_status: state }) =>
      // A live view that is well is "active".
      typeof state === "string" && state !== "active" ? [[name, state]] : [],
    ),
  );
}

export async function listObjects(send: Send, kind: Kind): Promise<readonly DatabaseObject[]> {
  const found = (await relations(send)).filter(({ table_type: type }) => type === KINDS[kind].letter);
  if (found.length === 0) return [];
  const states = await statesOf(send, kind);
  return found.map(({ table_name: name, table_row_count: rows, table_suspended: suspended }) => {
    const rowCount = figureOf(rows);
    const status = states.get(name) ?? (suspended === true ? "suspended" : undefined);
    return {
      path: [name],
      name,
      kind,
      ...(rowCount === undefined ? {} : { rowCount }),
      ...(status === undefined ? {} : { status }),
    };
  });
}

/** What the server says of each column of `name`. */
export async function tableColumns(send: Send, name: string): Promise<readonly JsonObject[]> {
  const rows = await ask(send, `SELECT * FROM table_columns(${asText(name)}) LIMIT ${MAX_COLUMNS + 1}`);
  if (rows.length > MAX_COLUMNS) throw new QuestdbError("byte-budget-refusal", TOO_MANY_COLUMNS);
  return rows;
}

export async function describeOne(send: Send, path: readonly string[]): Promise<ObjectDetail> {
  const rows = await tableColumns(send, nameOf(path));
  const columns = rows.map(({ column, type, designated }): ColumnSchema => ({
    name: String(column),
    type: String(type),
    nullable: designated !== true && !NEVER_NULL.has(String(type)),
    isPrimary: false,
  }));
  // An index of QuestDB is a property of its one column and has no name.
  const indexes = rows
    .filter(({ indexed }) => indexed === true)
    .map(({ column }) => ({ name: String(column), columns: [String(column)], unique: false }));
  return { path, columns, indexes, foreignKeys: [] };
}

/**
 * The columns of the first tables of a kind. One the server refuses is left out, since somebody may have dropped it
 * after it was listed; where it refuses every one, that is the answer. Where the answers pass what one call may take,
 * those that were read by then are the answer.
 */
export async function describeAll(
  send: Send,
  { kind, limit = MAX_DESCRIBED }: { readonly kind: Kind; readonly limit?: number | undefined },
): Promise<ObjectDetailBatch> {
  const found = (await relations(send)).filter(({ table_type: type }) => type === KINDS[kind].letter);
  const wanted = found.slice(0, limit).map(({ table_name: name }) => name);
  const answers: (ObjectDetail | QuestdbError)[] = [];
  let passed: TotalPassedError | undefined;
  let next = 0;
  const work = async (): Promise<void> => {
    for (let at = next++; at < wanted.length && passed === undefined; at = next++) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- each of the few workers asks for one table after the other.
        answers[at] = await describeOne(send, [wanted[at] as string]);
      } catch (error) {
        if (error instanceof TotalPassedError) passed = error;
        else if (isRefusal(error)) answers[at] = error;
        else throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: DESCRIBED_AT_ONCE }, work));
  const details = answers.filter((answer): answer is ObjectDetail => !(answer instanceof QuestdbError));
  const failed = passed ?? answers[0];
  if (details.length === 0 && failed !== undefined) throw failed;
  if (passed !== undefined) {
    const read = details.length;
    return { details, truncated: { limit: read, reason: `Only ${read} were read. ${passed.message}` } };
  }
  const reason = `Only the first ${limit.toLocaleString("en-US")} were read.`;
  return { details, ...(found.length > limit ? { truncated: { limit, reason } } : {}) };
}
