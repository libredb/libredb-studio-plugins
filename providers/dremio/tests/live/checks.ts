/**
 * The checks of dremio-live.ts, which starts this file under Bun and under Node.js and hands it the built bundle and
 * the connection as JSON on its standard input. Each check prints a number, "ok", "different" or "not run", and the
 * sentence that stands here: never what the server said, a name of it, or anything of the connection.
 */
import { readFileSync } from "node:fs";
import { lookup } from "node:dns";

/** What the bundle and the server answer is read as JavaScript, as Studio reads it. */
// oxlint-disable-next-line typescript/no-explicit-any -- see above.
type Loose = any;

const input = JSON.parse(readFileSync(0, "utf8")) as Loose;
const { impl } = ((await import(input.bundle)) as Loose).default as Loose;
const { connection, tls, writeIn } = input as Loose;

const context = (ms = 60_000) => ({
  deadline: Date.now() + ms,
  signal: AbortSignal.timeout(ms),
  env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const openWith = (policy: object = {}, over: object = {}): Promise<Loose> =>
  impl.open({
    ...context(),
    engine: "dremio",
    connectionId: "live",
    connection: { ...connection, ...over },
    ...(tls === undefined ? {} : { tls }),
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
      sendsStatements: true,
      allowExternalFileAccess: false,
      refuseWrites: false,
      managed: false,
      literalSeedFile: false,
      ...policy,
    },
  });

async function run(handle: Loose, statement: string, { runId = undefined as string | undefined, limit = 501 } = {}) {
  const request = { statement, page: { limit, offset: 0 }, ...(runId === undefined ? {} : { runId }) };
  const { results, warnings } = await impl.console.execute(handle, request, context(120_000));
  const [source] = results as Loose[];
  const rows: unknown[][] = [];
  try {
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- a source is read batch after batch.
      const batch = await source.next({ maxRows: 10_000, maxBytes: 64_000_000, measure: () => 1 });
      rows.push(...(batch.rows as unknown[][]));
      ({ done } = batch as Loose);
    }
  } finally {
    await source.close();
  }
  return { rows, source, warnings: warnings as Loose[] };
}
const refusal = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "",
    (error: Error) => error.message,
  );

const counts = { ok: 0, different: 0, "not run": 0 };
function tell(state: keyof typeof counts, what: string): void {
  counts[state] += 1;
  const nth = String(counts.ok + counts.different + counts["not run"]).padStart(2);
  console.log(`${nth} ${state.padEnd(9)} ${what}`);
}
async function check(what: string, holds: () => Promise<boolean>): Promise<void> {
  tell((await holds().catch(() => false)) ? "ok" : "different", what);
}

/** One row of a value of each type, and the cells they are shown as. */
const VALUES = `SELECT CAST(9223372036854775807 AS BIGINT) AS a, CAST(1 AS INTEGER) AS b, CAST(1.10 AS DECIMAL(38,2)) AS c,
  CAST(1.5 AS DOUBLE) AS d, TRUE AS e, DATE '2026-01-02' AS f, TIME '03:04:05' AS g,
  TIMESTAMP '2026-01-02 03:04:05' AS h, CONVERT_TO('A', 'UTF8') AS i, CAST(NULL AS VARCHAR) AS j`;
const CELLS = [
  "9223372036854775807",
  1,
  "1.10",
  1.5,
  true,
  "2026-01-02",
  "03:04:05.000",
  "2026-01-02 03:04:05.000",
  "QQ==",
  null,
];
const DIGITS = `(VALUES ${Array.from({ length: 10 }, (_, digit) => `(${digit})`).join(", ")})`;
/** A read that takes longer than anybody waits, over ten rows joined with themselves. */
const LONG = `SELECT COUNT(*) FROM ${Array.from({ length: 11 }, (_, at) => `${DIGITS} AS t${at}(n)`).join(", ")}
  WHERE ${Array.from({ length: 11 }, (_, at) => `t${at}.n`).join(" + ")} = 7`;

let handle: Loose;
let table: string | undefined;

/** Ends what this file started: its table and, with the handle, its statements and its login. */
async function cleanUp(): Promise<void> {
  if (handle === undefined) return;
  if (table !== undefined) await run(handle, `DROP TABLE IF EXISTS ${table}`);
  await impl.close(handle, context(15_000));
  handle = undefined;
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    void cleanUp()
      .catch(() => console.log("The clean-up after the signal failed."))
      .finally(() => process.exit(1));
  });
}

async function reads(): Promise<void> {
  await check("health answers and states no session it cannot know", async () => {
    const { roundTripMs, activeSessions } = await impl.health(handle, context());
    return roundTripMs >= 0 && activeSessions.length === 0;
  });
  await check("a value of each type is shown with every digit", async () => {
    const { rows } = await run(handle, VALUES);
    return JSON.stringify(rows) === JSON.stringify([CELLS]);
  });
  await check("a list and an object are the text the server wrote", async () => {
    const { rows } = await run(handle, `SELECT CONVERT_FROM('{"a":[1,2]}', 'JSON') AS a`);
    return rows[0]?.[0] === '{"a":[1,2]}';
  });
  await check("a semicolon at the end is taken", async () => (await run(handle, "SELECT 1;")).rows.length === 1);
  await check("a second statement is refused before it is sent", async () =>
    (await refusal(run(handle, "SELECT 1; SELECT 2"))).endsWith("Nothing was sent."),
  );
  await check("a page is no longer than was asked for", async () => {
    const { rows } = await run(handle, `SELECT a.n FROM ${DIGITS} AS a(n), ${DIGITS} AS b(n)`, { limit: 30 });
    return rows.length === 30;
  });
  await check("a fault in a statement has its place", async () => {
    const error = await run(handle, "SELECT\n  FORM 1 1").then(
      () => undefined,
      (thrown: Loose) => thrown,
    );
    return Object.getOwnPropertySymbols(error).some((key) => key.description === "libredb.provider-error-position");
  });
  await check("a fault while it runs is told without the server's stack", async () => {
    const message = await refusal(run(handle, "SELECT CAST(n AS INTEGER) FROM (VALUES ('a')) AS t(n)"));
    return message !== "" && !/\n\s+at |\(org\.|\(java\./.test(message);
  });
  await check("a comment that opens with /*** ends at the next */", async () => {
    const { rows } = await run(handle, "SELECT 1 /***/ + 10 /* */ + 100");
    return rows[0]?.[0] === 101;
  });
  await check("USE has no effect on the next statement, and the answer says so", async () => {
    const { warnings } = await run(handle, "USE sys");
    return warnings.some(({ message }) => message.startsWith("Each statement runs by itself here"));
  });
  await check("a cancel stops a statement that runs", async () => {
    const ended = refusal(run(handle, LONG, { runId: "long" }));
    await new Promise((resolve) => {
      setTimeout(resolve, 3_000);
    });
    const { cancelled } = await impl.console.cancel(handle, { runId: "long" }, context());
    return cancelled === true && (await ended).startsWith("Dremio stopped the statement.");
  });
}

async function tree(): Promise<void> {
  const ask = (request: object) => impl.objects.tree(handle, request, context());
  let containers: Loose[] = [];
  await check("the tree shows the spaces and the sources", async () => {
    ({ containers } = await ask({ action: "containers" }));
    return Array.isArray(containers);
  });
  const [first] = containers;
  if (first === undefined) return tell("not run", "the entries of a space or a source: there is none");
  await check("a space or a source counts and lists its tables alike", async () => {
    const { counts: kinds } = await ask({ action: "count", container: first.path });
    const { objects } = await ask({ action: "list", container: first.path, kind: "table" });
    return kinds.table.count === objects.length;
  });
}

async function readOnly(): Promise<void> {
  const guarded = await openWith({ refuseWrites: true });
  try {
    await check("a read-only connection sends a read", async () => {
      const { rows } = await run(guarded.handle, "SELECT UPPER('a') AS a");
      return rows[0]?.[0] === "A";
    });
    await check("a read-only connection refuses a write before it is sent", async () =>
      (await refusal(run(guarded.handle, "DROP TABLE a_table_that_is_not_there"))).endsWith("Nothing was sent."),
    );
  } finally {
    await impl.close(guarded.handle, context(15_000));
  }
}

async function writes(): Promise<void> {
  if (writeIn === undefined) return tell("not run", "writes: DREMIO_LIVE_WRITE_IN names no folder");
  table = `${writeIn}."libredb live ${crypto.randomUUID()}"`;
  const counted = async (statement: string, rows: number) => {
    const { source } = await run(handle, statement);
    return source.rowCount === rows;
  };
  await check("a table is made", async () => {
    await run(handle, `CREATE TABLE ${table} (id INTEGER, "a ""name"" of its own" VARCHAR)`);
    return true;
  });
  await check("an INSERT states its rows", () => counted(`INSERT INTO ${table} VALUES (1, 'a'), (2, 'b')`, 2));
  await check("an UPDATE states its rows", () => counted(`UPDATE ${table} SET id = id + 1`, 2));
  await check("what was written is read", async () => {
    const { rows } = await run(handle, `SELECT * FROM ${table} ORDER BY id`);
    return JSON.stringify(rows) === '[[2,"a"],[3,"b"]]';
  });
  await check("a DELETE states its rows", () => counted(`DELETE FROM ${table} WHERE id = 2`, 1));
  await check("the table is dropped", async () => {
    await run(handle, `DROP TABLE ${table}`);
    table = undefined;
    return true;
  });
}

const runtime = process.versions.bun === undefined ? "Node.js" : "Bun";
console.log(`\n${runtime}, ${input.what}`);
await check("the sign-in is taken and the top level is read", async () => {
  ({ handle } = await openWith());
  return true;
});
if (handle === undefined) tell("not run", "everything else: the connection did not open");
else {
  try {
    if (input.isScripted !== true) await reads();
    await tree();
    await readOnly();
    if (input.isScripted !== true) await writes();
  } finally {
    await cleanUp();
  }
}
console.log(`${runtime}: ${counts.ok} ok, ${counts.different} different, ${counts["not run"]} not run`);
process.exitCode = counts.different === 0 ? 0 : 1;
