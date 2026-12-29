/**
 * The package against Amazon Redshift, in a schema of its own that it makes and drops: redshift-live.ts runs it where the
 * variables of a connection are set. Beside its checks it prints what the server does where AWS's documents say nothing.
 */
import {
  check,
  close,
  context,
  execute,
  finish,
  holds,
  impl,
  input,
  type Loose,
  open,
  READ_ONLY,
  refusal,
  rows,
  tree,
} from "./record";

const { connection } = input as Loose;
const TLS = { mode: "verify-system" };
const SCHEMA = `libredb_check_${Date.now().toString(36)}`;
const scope = { scope: "check" };
/** Shorter where only the script itself is tried, on a server that is not Redshift. */
const MINUTE_MS = Number(input.minuteMs ?? 60_000);
const QUIET_MS = 2 * MINUTE_MS;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const { handle, ...told } = await open(connection, TLS);
const guarded = await open(connection, TLS, READ_ONLY);
const inSchema = [connection.database, SCHEMA];

/** Prints what the server did. It passes whatever that is. */
async function learn(question: string, work: () => Promise<unknown>): Promise<void> {
  await check(question, () => work().catch((error: unknown) => (error as Error).message));
}

/** The words, the code and the kind of a refusal. */
const wordsOf = async (call: Promise<unknown>): Promise<string> => {
  const { kind, sqlState, message } = await refusal(call);
  return `${kind}, ${sqlState ?? "no code"}, ${message}`;
};

await check("signs in, and the server says that it is Redshift", async () => {
  holds(told.cautions === undefined, told.cautions);
  return (await rows(handle, "SELECT version()"))[0][0];
});
await check("makes a schema with a table, a view and a procedure", async () => {
  const statements = [
    `CREATE SCHEMA ${SCHEMA}`,
    `CREATE TABLE ${SCHEMA}.parent (id int PRIMARY KEY, name varchar(20))`,
    `CREATE TABLE ${SCHEMA}.child (id int, parent int REFERENCES ${SCHEMA}.parent (id), amount numeric(10,2), doc super)`,
    `INSERT INTO ${SCHEMA}.parent VALUES (1, 'a'), (2, 'b')`,
    `CREATE VIEW ${SCHEMA}.seen AS SELECT id FROM ${SCHEMA}.parent`,
    `CREATE PROCEDURE ${SCHEMA}.does(a int) AS $$ BEGIN NULL; END; $$ LANGUAGE plpgsql`,
  ];
  // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
  for (const statement of statements) await execute(handle, statement, scope);
});
await check("lists the databases, the schemas and the objects", async () => {
  const databases = (await tree(handle, { action: "containers" })).containers;
  holds(
    databases.some(({ isSessionDefault }: Loose) => isSessionDefault === true),
    databases,
  );
  const schemas = (await tree(handle, { action: "containers", parent: [connection.database] })).containers;
  holds(
    schemas.some(({ name }: Loose) => name === SCHEMA),
    schemas,
  );
  const { counts } = await tree(handle, { action: "count", container: inSchema });
  holds(counts.table.count === 2 && counts.view.count === 1 && counts.procedure.count === 1, counts);
});
await check("describes a table with its foreign key, alone and with the others", async () => {
  const { detail } = await tree(handle, { action: "describe", path: [...inSchema, "child"], kind: "table" });
  holds(detail.columns.length === 4 && detail.foreignKeys.length === 1, detail);
  const { details } = await tree(handle, { action: "describeMany", container: inSchema, kind: "table" });
  holds(details.length === 2, details);
});
await check("shows the statement of a table, a view and a procedure", async () => {
  const objects = [
    ["child", "table"],
    ["seen", "view"],
    ["does(integer)", "procedure"],
  ];
  for (const [name, kind] of objects) {
    // oxlint-disable-next-line no-await-in-loop -- one read follows another.
    const { parts } = await impl.objects.source(handle, { path: [...inSchema, name], kind }, context());
    holds(typeof parts[0].text === "string", parts);
  }
});
await learn("a page of 10 rows of a large result ends by itself", async () => {
  const started = performance.now();
  const read = await rows(handle, "SELECT a.oid FROM pg_attribute x, pg_attribute y, pg_class a", {
    page: { limit: 10, offset: 0 },
    ...scope,
  });
  return `${read.length} rows in ${Math.round(performance.now() - started)} ms`;
});
await learn("a statement that runs is stopped", async () => {
  const running = wordsOf(
    execute(handle, "SELECT count(*) FROM pg_attribute a, pg_attribute b, pg_attribute c", { runId: "r", ...scope }),
  );
  await sleep(2_000);
  const started = performance.now();
  const { cancelled } = await impl.console.cancel(handle, { runId: "r" }, context());
  return `cancelled ${cancelled}, after ${Math.round(performance.now() - started)} ms: ${await running}`;
});
await check("sends no write on a read-only connection, and runs a read", async () => {
  const refused = await refusal(execute(guarded.handle, `DELETE FROM ${SCHEMA}.parent`));
  holds(refused.outcome === "not-sent", refused);
  holds((await rows(guarded.handle, `SELECT count(*) FROM ${SCHEMA}.parent`))[0][0] === 2, "the count");
});
for (const statement of [`DELETE FROM ${SCHEMA}.parent`, `CREATE TABLE ${SCHEMA}.made (a int)`, "SHOW DATABASES"]) {
  // oxlint-disable-next-line no-await-in-loop -- one question follows another.
  await learn(`BEGIN READ ONLY, then ${statement.split(" ")[0]}`, async () => {
    await execute(handle, "BEGIN READ ONLY", scope);
    const answer = await execute(handle, statement, scope).then(
      () => "the server runs it",
      (error: Loose) => wordsOf(Promise.reject(error)),
    );
    await execute(handle, "ROLLBACK", scope);
    return answer;
  });
}
await learn("a quote behind a backslash in a string", async () =>
  JSON.stringify(await rows(handle, String.raw`SELECT 'a\\', 'b\'c'`, scope)),
);
await learn("the text of SUPER, VARBYTE and an interval", async () =>
  JSON.stringify(
    await rows(
      handle,
      "SELECT JSON_PARSE('{\"a\":1.10}'), TO_VARBYTE('ab', 'utf8'), interval '1 day' day to second",
      scope,
    ),
  ),
);
await learn("a table whose name has an upper-case letter", async () => {
  await execute(handle, "SET enable_case_sensitive_identifier TO true", scope);
  await execute(handle, `CREATE TABLE ${SCHEMA}."Upper" (a int)`, scope);
  const { detail } = await tree(handle, { action: "describe", path: [...inSchema, "Upper"], kind: "table" });
  return `${detail.columns.length} column`;
});
await learn("words and code of a table that is not there", () => wordsOf(execute(handle, "SELECT * FROM nope_nope")));
for (const request of [
  { panel: "overview" },
  { panel: "activeSessions", limit: 10 },
  { panel: "slowQueries", limit: 10 },
  { panel: "tables" },
]) {
  // oxlint-disable-next-line no-await-in-loop -- one panel follows another.
  await learn(`the panel ${request.panel}`, async () => {
    const answer = await impl.monitoring.panel(handle, request, context());
    return JSON.stringify(answer).slice(0, 300);
  });
}
await check("answers health", async () => `${(await impl.health(handle, context())).roundTripMs} ms`);
await learn(
  "the health of a connection, once a minute for five minutes: what sys_serverless_usage has charged",
  async () => {
    const usage = () =>
      rows(
        handle,
        "SELECT start_time, compute_seconds, charged_seconds FROM sys_serverless_usage WHERE start_time > dateadd(minute, -15, getdate()) ORDER BY start_time",
      );
    const before = await usage();
    const asked: string[] = [];
    // Quiet first, so that the minute the query above is billed for is over.
    await sleep(QUIET_MS);
    // As the server writes a time: 2026-01-31 10:00:00.
    const first = new Date().toISOString().replace("T", " ");
    for (let minute = 0; minute < 5; minute += 1) {
      asked.push(new Date().toISOString().slice(11, 19));
      // oxlint-disable-next-line no-await-in-loop -- one a minute.
      await impl.health(handle, context());
      // oxlint-disable-next-line no-await-in-loop -- the same.
      await sleep(MINUTE_MS);
    }
    const behind = await usage();
    // AWS says that a charge can stand in another minute than its compute, and to add the minutes up.
    const since = behind.filter(([start]) => String(start).slice(0, 16) >= first.slice(0, 16));
    const [compute, charged] = [1, 2].map((at) => since.reduce((sum, row) => sum + Number(row[at]), 0));
    return `before ${JSON.stringify(before)}; health asked at ${asked.join(", ")} UTC; behind it ${JSON.stringify(behind)}; from the first one on: compute_seconds ${compute}, charged_seconds ${charged} in ${since.length} minutes`;
  },
);
await check("drops its schema", async () => {
  await execute(handle, `DROP SCHEMA ${SCHEMA} CASCADE`, scope);
});
await close(guarded.handle);
await close(handle);
finish(connection.password);
