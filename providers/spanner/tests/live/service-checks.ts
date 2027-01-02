/**
 * The questions only Google Cloud Spanner can answer, asked through the package's built bundle. Every table made here
 * has a name that begins with libredb_live_, and is dropped at the end, also after a failure. A line is a number, "ok",
 * "different" or "not run", and a sentence of this file's own with what was counted or timed: no word of the server's,
 * no name of a project or a database and no key.
 *
 * Its input is one line of JSON (live-run.ts writes it) with the bundle's path, the fields of the connection and the
 * two databases. A signal, or the end of the script that started it, stops what runs, and then the tables are dropped
 * and the connection is closed as at any other end.
 */
import * as calls from "./console";
import { type Engine, impl, type Loose, pause, runtime, scriptGone, slowCount } from "./console";
import { INDEXES, OTHER, SEARCH_INDEX, TABLE } from "./made";

const ending = new AbortController();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => ending.abort());
scriptGone.addEventListener("abort", () => ending.abort());
// It can be gone already, while the bundle was being loaded.
if (scriptGone.aborted) ending.abort();
// Nobody may be reading any more, and the tables are dropped all the same.
for (const output of [process.stdout, process.stderr]) output.on("error", () => undefined);
const throwIfEnding = (): void => ending.signal.throwIfAborted();

const context = () => calls.context(60_000, ending.signal);
/** Runs a statement that the end of the checks stops. */
const run = async (handle: Loose, statement: string, more: Loose = {}): Promise<calls.Ran> => {
  throwIfEnding();
  return calls.run(handle, statement, { signal: ending.signal, ...more });
};
/** What a refused call says; a call the end stopped says nothing of the server. */
async function refusal(work: Promise<unknown>): Promise<string> {
  const told = await calls.refusal(work);
  throwIfEnding();
  return told;
}

let failed = false;

const TIMES = 20;
const SILENT_MS = 300_000;
const LONG = { ms: 900_000 };

function line(question: number, state: "ok" | "different" | "not run", sentence: string): void {
  console.log(`${String(question).padStart(2)}. ${state.padEnd(9)} ${sentence}`);
}

/** Asks one question; one that could not be asked says so, and never why in the server's words. */
async function ask(question: number, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    throwIfEnding();
    line(question, "not run", `the question could not be asked: a failure of kind ${kindOf(error)}`);
  }
}
const kindOf = (error: unknown): string => String((error as Loose)?.cause?.kind ?? (error as Loose)?.name ?? "unknown");

/** Numbers in their order: the least, the middle and the greatest. */
function spread(numbers: readonly number[]): string {
  const sorted = [...numbers].sort((one, other) => one - other);
  return `${sorted[0]} to ${sorted.at(-1)} ms, ${sorted[Math.floor(sorted.length / 2)]} ms in the middle`;
}

const SCHEMA: Readonly<Record<Engine, readonly string[]>> = {
  spanner: [
    `CREATE TABLE ${TABLE} (Id INT64 NOT NULL, B INT64 NOT NULL, Note STRING(MAX), Tok TOKENLIST AS (TOKENIZE_FULLTEXT(Note)) HIDDEN) PRIMARY KEY (Id, B)`,
    `CREATE TABLE ${OTHER} (Id INT64 NOT NULL, X INT64, Y INT64, CONSTRAINT libredb_live_fk FOREIGN KEY (X, Y) REFERENCES ${TABLE} (B, Id)) PRIMARY KEY (Id)`,
  ],
  spannerpg: [
    `CREATE TABLE ${TABLE} (id bigint NOT NULL, b bigint NOT NULL, note text, PRIMARY KEY (id, b))`,
    `CREATE TABLE ${OTHER} (id bigint PRIMARY KEY, x bigint, y bigint, CONSTRAINT libredb_live_fk FOREIGN KEY (x, y) REFERENCES ${TABLE} (b, id))`,
  ],
};

async function silence(handle: Loose): Promise<void> {
  for (let thousands = 200_000; thousands <= 200_000_000; thousands *= 4) {
    const started = Date.now();
    // oxlint-disable-next-line no-await-in-loop -- each statement is longer than the one before it, until one is long enough.
    const told = await refusal(run(handle, `SELECT ${slowCount("spanner", thousands)} AS n`, LONG));
    const seconds = Math.round((Date.now() - started) / 1_000);
    if (told !== "answered")
      return line(1, "different", `a statement that sent nothing ended with a failure after ${seconds} s`);
    if (seconds * 1_000 >= SILENT_MS)
      return line(1, "ok", `a statement that sent nothing for ${seconds} s was answered`);
  }
  line(1, "not run", "no statement here was silent for five minutes");
}

/** Starts `statement`, stops it after `wait` and answers how long the stop took and what was told. */
async function stopped(handle: Loose, statement: string, wait: number) {
  const told = refusal(run(handle, statement, { runId: "live", ms: 120_000 }));
  await pause(wait);
  const started = Date.now();
  await impl.console.cancel(handle, { runId: "live" }, calls.context());
  return { took: Date.now() - started, told: await told };
}

async function leaves(handle: Loose): Promise<void> {
  const times: number[] = [];
  let left = 0;
  for (let nth = 0; nth < TIMES; nth += 1) {
    const mark = `libredb_live_${nth}_`;
    // oxlint-disable-next-line no-await-in-loop -- one query after the other, each looked for by its own mark.
    await stopped(handle, `SELECT ${slowCount("spanner", 4_000_000)} AS ${mark}`, 3_000);
    const started = Date.now();
    let there = true;
    while (there && Date.now() - started < 30_000) {
      // oxlint-disable-next-line no-await-in-loop -- asks again after a moment.
      const { activeSessions } = await impl.monitoring.panel(handle, { panel: "activeSessions" }, context());
      there = activeSessions.some(({ query }: Loose) => String(query).includes(mark));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      if (there) await pause(200);
    }
    if (there) left += 1;
    else times.push(Date.now() - started);
  }
  if (times.length === 0)
    return line(2, "different", `none of ${TIMES} stopped queries left the running ones within 30 s`);
  line(
    2,
    left === 0 ? "ok" : "different",
    `${times.length} of ${TIMES} stopped queries left the running ones, after ${spread(times)}`,
  );
}

async function rollbacks(engine: Engine, handle: Loose): Promise<void> {
  const times: number[] = [];
  let [wrong, open] = [0, 0];
  const count = async () =>
    Number((await run(handle, `SELECT COUNT(*) FROM ${TABLE} WHERE Id > 1000000`)).rows[0]?.[0]);
  for (let nth = 0; nth < TIMES; nth += 1) {
    const text = `INSERT INTO ${TABLE} (Id, B) VALUES (${1_000_001 + nth}, ${slowCount(engine, engine === "spanner" ? 400_000 : 4_000)})`;
    // oxlint-disable-next-line no-await-in-loop -- one write after the other, each counted in the table.
    const before = await count();
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const { took, told } = await stopped(handle, text, 100 + nth * 100);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const isMade = (await count()) === before + 1;
    times.push(took);
    if (/may have been made/.test(told)) open += 1;
    else if (isMade !== (told === "answered")) wrong += 1;
  }
  line(
    3,
    wrong === 0 ? "ok" : "different",
    `${engine}: ${TIMES} stops of a write took ${spread(times)}; ${wrong} told wrongly, ${open} told as not known`,
  );
}

async function catalog(engine: Engine, handle: Loose): Promise<void> {
  const states: string[] = [];
  for (const panel of ["activeSessions", "slowQueries"]) {
    states.push(
      `${panel} ${(await refusal(impl.monitoring.panel(handle, { panel }, context()))) === "answered" ? "read" : "refused"}`,
    );
  }
  const container = engine === "spanner" ? [] : ["public"];
  const { counts } = await impl.objects.tree(handle, { action: "count", container }, context());
  states.push(`functions ${counts.function.count === undefined ? "refused" : "read"}`);
  line(5, states.some((state) => state.endsWith("refused")) ? "different" : "ok", `${engine}: ${states.join(", ")}`);
}

async function keys(engine: Engine, handle: Loose): Promise<void> {
  const pair = "f.column_name, u.column_name";
  const text = `SELECT ${pair} FROM information_schema.referential_constraints AS r JOIN information_schema.key_column_usage AS f ON f.constraint_name = r.constraint_name JOIN information_schema.key_column_usage AS u ON u.constraint_name = r.unique_constraint_name AND u.ordinal_position = f.position_in_unique_constraint WHERE r.constraint_name = 'libredb_live_fk' ORDER BY f.ordinal_position`;
  const { rows } = await run(handle, text);
  const path = engine === "spanner" ? [OTHER] : ["public", OTHER];
  const { detail } = await impl.objects.tree(handle, { action: "describe", path, kind: "table" }, context());
  const told = detail.foreignKeys.map(({ columnName, referencedColumn }: Loose) => [columnName, referencedColumn]);
  const isAlike = JSON.stringify(rows) === JSON.stringify(told);
  line(
    6,
    isAlike ? "ok" : "different",
    `${engine}: the catalog gives ${isAlike ? "the same pairs as" : "other pairs than"} the DDL for a key of two columns`,
  );
}

async function names(engine: Engine, handle: Loose): Promise<void> {
  const quoted = engine === "spanner" ? "`default`" : '"default"';
  const told = await refusal(run(handle, `SELECT 1 FROM ${quoted}.${TABLE}`));
  line(
    7,
    told === "answered" ? "different" : "ok",
    `${engine}: the default schema ${told === "answered" ? "can" : "cannot"} be written as default`,
  );
}

async function searchIndex(handle: Loose): Promise<void> {
  await run(handle, `CREATE SEARCH INDEX ${SEARCH_INDEX} ON ${TABLE} (Tok)`, LONG);
  const { rows } = await run(
    handle,
    `SELECT i.IS_UNIQUE FROM INFORMATION_SCHEMA.INDEXES AS i WHERE i.INDEX_NAME = '${SEARCH_INDEX}'`,
  );
  line(
    8,
    rows[0]?.[0] === false ? "ok" : "different",
    `the catalog calls a search index ${rows[0]?.[0] === false ? "not unique" : "unique"}`,
  );
  await run(handle, `DROP SEARCH INDEX ${SEARCH_INDEX}`, LONG);
}

async function changes(engine: Engine, handle: Loose): Promise<void> {
  const [first, second] = INDEXES;
  const make = (name: string) => `CREATE INDEX ${name} ON ${TABLE} (note)`;
  const started = Date.now();
  await run(handle, make(first), LONG);
  const seconds = Math.round((Date.now() - started) / 1_000);
  const { took, told } = await stopped(handle, make(second), 2_000);
  const { rows } = await run(
    handle,
    `SELECT COUNT(*) FROM information_schema.indexes AS i WHERE i.index_name = '${second}'`,
  );
  const isThere = rows[0]?.[0] === 1;
  const isOpen = /has not confirmed/.test(told);
  const holds = isOpen || isThere === (told === "answered");
  line(
    9,
    holds ? "ok" : "different",
    `${engine}: an index took ${seconds} s; one that was stopped was answered in ${took} ms and is ${isThere ? "" : "not "}there, told as ${told === "answered" ? "made" : isOpen ? "not confirmed" : "cancelled"}`,
  );
  await run(handle, `DROP INDEX ${first}`, LONG);
  if (isThere) await run(handle, `DROP INDEX ${second}`, LONG);
}

async function large(handle: Loose): Promise<void> {
  const text = "SELECT CONCAT(REPEAT('x', 900000), CAST(n AS STRING)) AS t FROM UNNEST(GENERATE_ARRAY(1, 60)) AS n";
  const { rows } = await run(handle, text, LONG);
  const isWhole = rows.length === 60 && rows.every(([each]) => String(each).startsWith("x".repeat(900_000)));
  line(11, isWhole ? "ok" : "different", `54 MB in 60 rows were ${isWhole ? "" : "not "}read whole`);
}

/** Takes away what these checks made, whatever ended them: a table with an index on it cannot be dropped. */
async function clear(engine: Engine, handle: Loose): Promise<void> {
  const drops = [
    ...(engine === "spanner" ? [`SEARCH INDEX IF EXISTS ${SEARCH_INDEX}`] : []),
    ...INDEXES.map((name) => `INDEX IF EXISTS ${name}`),
    `TABLE IF EXISTS ${OTHER}`,
    `TABLE IF EXISTS ${TABLE}`,
  ];
  for (const drop of drops) {
    // oxlint-disable-next-line no-await-in-loop -- in this order, each behind the changes before it.
    const told = await calls.refusal(calls.run(handle, `DROP ${drop}`, LONG));
    if (told !== "answered") {
      failed = true;
      console.log(`    ${engine}: ${drop.split(" ").at(-1)} may be left there; drop it by hand`);
    }
  }
}

async function on(engine: Engine): Promise<void> {
  throwIfEnding();
  const handle = await calls.open(engine);
  try {
    const mine = `SELECT COUNT(*) FROM information_schema.tables AS t WHERE LOWER(t.table_name) IN ('${TABLE}', '${OTHER}')`;
    if ((await run(handle, mine)).rows[0]?.[0] !== 0) {
      failed = true;
      return console.log(
        `    ${engine}: not run, a table called ${TABLE} or ${OTHER} is there already; drop it by hand`,
      );
    }
    try {
      await questions(engine, handle);
    } finally {
      await clear(engine, handle);
    }
  } finally {
    await impl.close(handle, calls.context());
  }
}

async function questions(engine: Engine, handle: Loose): Promise<void> {
  for (const statement of SCHEMA[engine]) {
    // oxlint-disable-next-line no-await-in-loop -- the second table names the first.
    await run(handle, statement, LONG);
  }
  const rows = Array.from({ length: 1_000 }, (_, nth) => `(${nth + 1}, 1, 'note ${nth + 1}')`).join(", ");
  await run(handle, `INSERT INTO ${TABLE} (Id, B, Note) VALUES ${rows}`);
  if (engine === "spanner") {
    await ask(1, () => silence(handle));
    await ask(2, () => leaves(handle));
  }
  await ask(3, () => rollbacks(engine, handle));
  await ask(5, () => catalog(engine, handle));
  await ask(6, () => keys(engine, handle));
  await ask(7, () => names(engine, handle));
  if (engine === "spanner") await ask(8, () => searchIndex(handle));
  await ask(9, () => changes(engine, handle));
  if (engine === "spanner") await ask(11, () => large(handle));
}

console.log(`\n${runtime}, Google Cloud Spanner`);
for (const engine of ["spanner", "spannerpg"] as const) {
  try {
    // oxlint-disable-next-line no-await-in-loop -- one database after the other.
    await on(engine);
  } catch (error) {
    if (ending.signal.aborted) break;
    failed = true;
    console.log(`    ${engine}: not run, a failure of kind ${kindOf(error)}`);
  }
}
if (ending.signal.aborted) {
  console.log(failed ? "ended" : "ended: what ran was stopped, the tables are dropped and the connection is closed");
  process.exit(130);
}
line(10, "not run", "a second Commit is sent only behind a lost answer, which nothing here brings about");
process.exit(failed ? 1 : 0);
