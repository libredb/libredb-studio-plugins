/** The object tree: a Manticore server holds one list of tables, so they stand at the root, each of one of three kinds. */
import type {
  ColumnSchema,
  DatabaseObject,
  IndexSchema,
  KindCount,
  ObjectDetail,
  ObjectDetailBatch,
} from "@libredb/provider-sdk/calls";
import { TotalPassedError } from "./answer-total";
import { asked, textOf } from "./asked";
import type { Send } from "./client";
import { isRefusal, ManticoreError, notManticore, whereAnswered } from "./errors";
import { isName, nameOf } from "./names";

/** The server's word for each kind. A plain table is every other one, `rt` or `local`. */
export const KINDS = Object.freeze({ table: undefined, distributed: "distributed", percolate: "percolate" } as const);
export type Kind = keyof typeof KINDS;

/** The kind the tree asks for, which Studio takes from the manifest. */
export function kindOf(kind: string): Kind {
  if (!Object.hasOwn(KINDS, kind)) throw new TypeError(`no kind of the manifest: ${kind}`);
  return kind as Kind;
}

export interface Table {
  readonly name: string;
  readonly kind: Kind;
}

const MAX_TABLES = 10_000;
const TOO_MANY = "This server has more than 10,000 tables, more than the tree lists.";
const MAX_DESCRIBED = 200;
const DESCRIBED_AT_ONCE = 4;
const COLUMNS = ["Field", "Type", "Properties"];
/** The columns of the same statement for a distributed table, which names its parts. */
const PARTS = ["Agent", "Type"];

/** The tables this user may read, as the server lists them. */
export async function listTables(send: Send): Promise<readonly Table[]> {
  const { rows } = await asked(send, "SHOW TABLES", ["Table", "Type"]);
  if (rows.length > MAX_TABLES) throw new ManticoreError("byte-budget-refusal", TOO_MANY);
  return rows.map(([cell, type]) => {
    const name = textOf(cell);
    if (name === undefined || typeof type !== "string") throw notManticore();
    return { name, kind: type === "distributed" || type === "percolate" ? type : "table" };
  });
}

export async function countObjects(send: Send): Promise<Readonly<Record<string, KindCount>>> {
  const count = async (): Promise<(kind: string) => KindCount> => {
    try {
      const tables = await listTables(send);
      return (kind) => ({ count: tables.filter((table) => table.kind === kind).length });
    } catch (error) {
      if (!(error instanceof ManticoreError) || error.kind !== "byte-budget-refusal") throw error;
      return () => ({ unavailable: error.message });
    }
  };
  const of = await count();
  return Object.fromEntries(Object.keys(KINDS).map((kind) => [kind, of(kind)]));
}

export async function listObjects(send: Send, kind: Kind): Promise<readonly DatabaseObject[]> {
  const tables = await listTables(send);
  return tables.filter((table) => table.kind === kind).map(({ name }) => ({ path: [name], name, kind }));
}

/** The columns with an index of their own. A server that refuses to say leaves them out. */
async function indexesOf(send: Send, name: string): Promise<ObjectDetail["indexes"]> {
  const set = await whereAnswered(asked(send, `SHOW TABLE ${name} INDEXES`, ["Name", "Type", "Enabled", "Percent"]));
  if (set === undefined) return { unavailable: "The server does not say which indexes this table has." };
  return set.rows.map(([cell]): IndexSchema => {
    const index = textOf(cell) ?? "";
    // A member of a JSON column is written behind it: j['a']['b'].
    return { name: index, columns: [index.replace(/\[[\s\S]*$/, "")], unique: false };
  });
}

/** What is known of one table. The same statement names the columns of a table, a percolate one too. */
export async function describeOne(send: Send, path: readonly string[]): Promise<ObjectDetail> {
  const name = nameOf(path);
  const set = await asked(send, `DESC ${name} TABLE`, COLUMNS, PARTS);
  if (set.columns?.length !== COLUMNS.length) return { path, columns: [], indexes: [], foreignKeys: [] };
  const columns = set.rows.map(([field, type, properties]): ColumnSchema => {
    if (typeof field !== "string" || typeof type !== "string") throw notManticore();
    return {
      name: field,
      type: [type, textOf(properties) ?? ""].filter((part) => part !== "").join(" "),
      nullable: false,
      isPrimary: field === "id",
    };
  });
  return { path, columns, indexes: await indexesOf(send, name), foreignKeys: [] };
}

/**
 * What is known of the first tables of a kind. One the server refuses is left out, since somebody may have dropped it
 * after it was listed; where it refuses every one, that is the answer. Where the answers pass what one call may take,
 * those that were read by then are the answer.
 */
export async function describeAll(
  send: Send,
  { kind, limit = MAX_DESCRIBED }: { readonly kind: Kind; readonly limit?: number | undefined },
): Promise<ObjectDetailBatch> {
  const found = (await listTables(send)).filter((table) => table.kind === kind && isName(table.name));
  const wanted = found.slice(0, limit);
  const answers: (ObjectDetail | ManticoreError)[] = [];
  let passed: TotalPassedError | undefined;
  let next = 0;
  const work = async (): Promise<void> => {
    for (let at = next++; at < wanted.length && passed === undefined; at = next++) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- each of the few workers asks for one table after the other.
        answers[at] = await describeOne(send, [(wanted[at] as Table).name]);
      } catch (error) {
        if (error instanceof TotalPassedError) passed = error;
        else if (isRefusal(error)) answers[at] = error;
        else throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: DESCRIBED_AT_ONCE }, work));
  const details = answers.filter((answer): answer is ObjectDetail => !(answer instanceof ManticoreError));
  const failed = passed ?? answers[0];
  if (details.length === 0 && failed !== undefined) throw failed;
  if (passed !== undefined) {
    const read = details.length;
    return { details, truncated: { limit: read, reason: `Only ${read} were read. ${passed.message}` } };
  }
  const reason = `Only the first ${limit.toLocaleString("en-US")} were read.`;
  return { details, ...(found.length > limit ? { truncated: { limit, reason } } : {}) };
}
