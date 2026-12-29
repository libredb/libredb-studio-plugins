/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (athena-live.ts writes it) with the bundle's path and MiniStack's port. Without a
 * port the server is Amazon Athena, and the connection is read from the caller's environment. It prints one line for
 * each check, which athena-live.ts shows without keys and addresses, and exits with 1 when one failed.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as { bundle: string; port?: number };
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;
const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
let [passed, failed] = [0, 0];

const socketEgress = {
  lookup: () => (host: string, options: Loose, callback: Loose) => resolve(host, options, callback),
};
const context = () => ({
  deadline: Date.now() + 60_000,
  signal: AbortSignal.timeout(60_000),
  env: { get: () => undefined },
  socketEgress,
});

async function open(connection: object, rest: object = {}): Promise<Loose> {
  return impl.open({
    ...context(),
    engine: "athena",
    connectionId: "live",
    connection,
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: {
      readOnly: false,
      sendsStatements: true,
      allowExternalFileAccess: false,
      refuseWrites: false,
      managed: false,
      literalSeedFile: false,
    },
    ...rest,
  });
}

/** Runs a statement and answers its columns, its first `limit` rows and its warnings. */
async function run(handle: Loose, statement: string, limit = 501, runId?: string): Promise<Loose> {
  const request = { statement, page: { limit, offset: 0 }, ...(runId === undefined ? {} : { runId }) };
  const answer = await impl.console.execute(handle, request, context());
  const [source] = answer.results;
  const rows: unknown[][] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- a source is read batch after batch.
    const batch = await source.next({ maxRows: 1_000, maxBytes: 8_000_000, measure: () => 1 });
    rows.push(...batch.rows);
    ({ done } = batch);
  }
  await source.close();
  return { columns: source.columns, rows, warnings: answer.warnings };
}

const refusal = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "answered",
    (error: Error) => error.message,
  );

async function check(what: string, work: () => Promise<unknown>, expected: unknown): Promise<void> {
  let got: unknown;
  try {
    got = await work();
  } catch (error) {
    got = `threw ${(error as Error).message}`;
  }
  const holds = JSON.stringify(got) === JSON.stringify(expected);
  if (holds) passed += 1;
  else failed += 1;
  console.log(`${holds ? "ok  " : "FAIL"} ${what}${holds ? "" : `: got ${JSON.stringify(got)}`}`);
}

async function onStandIn(port: number): Promise<void> {
  const connection = {
    host: "127.0.0.1",
    port,
    user: "EXAMPLEKEYID",
    password: "example-secret-key",
    outputLocation: "s3://results/",
    database: "shop",
  };
  const { handle, serverVersion } = await open(connection);
  const tree = (request: object) => impl.objects.tree(handle, request, context());
  const SHOP = ["AwsDataCatalog", "shop"];
  const names = (list: Loose[]) => list.map(({ name }) => name);

  await check("the open names the engine", async () => serverVersion, "Athena engine version 3");
  await check(
    "health answers",
    async () => (await impl.health(handle, context())).description,
    "The workgroup primary is enabled",
  );
  await check(
    "Test Connection says that no limit is set",
    async () => (await impl.testConnection.check(handle, context())).cautions.map(({ id }: Loose) => id),
    ["no-scan-limit"],
  );
  await check("the data sources", async () => names((await tree({ action: "containers" })).containers), [
    "AwsDataCatalog",
  ]);
  await check(
    "the databases, the connection's marked",
    async () =>
      (await tree({ action: "containers", parent: ["AwsDataCatalog"] })).containers.map((each: Loose) => [
        each.name,
        each.isSessionDefault,
      ]),
    [["shop", true]],
  );
  await check("the counts", async () => (await tree({ action: "count", container: SHOP })).counts, {
    table: { count: 1 },
    view: { count: 0 },
  });
  await check(
    "the tables",
    async () => names((await tree({ action: "list", container: SHOP, kind: "table" })).objects),
    ["people"],
  );
  const COLUMNS = ["id bigint", "name string", "price decimal(10,2)", "dt string"];
  const columnsOf = ({ columns }: Loose) => columns.map(({ name, type }: Loose) => `${name} ${type}`);
  await check(
    "a table's columns, the partition's last",
    async () => columnsOf((await tree({ action: "describe", path: [...SHOP, "people"], kind: "table" })).detail),
    COLUMNS,
  );
  await check(
    "every table's columns in one call",
    async () => (await tree({ action: "describeMany", container: SHOP, kind: "table" })).details.map(columnsOf),
    [COLUMNS],
  );
  await check(
    "a table's source",
    async () => {
      const { parts } = await impl.objects.source(handle, { path: [...SHOP, "people"], kind: "table" }, context());
      return JSON.parse(parts[0].text).Name;
    },
    "people",
  );
  await check(
    "a table's rows, a number beyond a double as its text",
    async () => (await run(handle, "SELECT id, name, price FROM people ORDER BY name;")).rows,
    [
      [1, "Ada", "12.500000000"],
      [2, "Bob", null],
      ["9007199254740993", "Zoe", "3.100000000"],
    ],
  );
  await check(
    "null, an empty text and the other types",
    async () => (await run(handle, "SELECT NULL AS n, '' AS e, true AS b, DATE '2026-01-02' AS d, 1.5e0 AS f")).rows,
    [[null, "", true, "2026-01-02", 1.5]],
  );
  await check(
    "a page holds what was asked for, over three requests",
    async () => {
      const { rows } = await run(handle, "SELECT range AS n FROM range(2500) ORDER BY 1", 2_400);
      return [rows.length, rows[0], rows[2_399]];
    },
    [2_400, [0], [2_399]],
  );
  await check(
    "a failure is the server's words",
    async () => (await refusal(run(handle, "SELECT * FROM nosuch"))).includes("nosuch"),
    true,
  );
  await check(
    "a cancel stops the statement",
    async () => {
      const running = refusal(run(handle, "SELECT count(*) FROM range(30000000000)", 501, "long"));
      await new Promise((done) => setTimeout(done, 700));
      const { cancelled } = await impl.console.cancel(handle, { runId: "long" }, context());
      return [cancelled, (await running).startsWith("The statement was cancelled.")];
    },
    [true, true],
  );
  await check(
    "a time that runs out stops the statement",
    async () => {
      const { handle: hurried } = await open(connection, { statementTimeoutMs: 1_000 });
      const said = await refusal(run(hurried, "SELECT count(*) FROM range(30000000001)"));
      await impl.close(hurried, context());
      return said.includes("query timeout of 1 s") && said.includes("The statement was stopped.");
    },
    true,
  );
  await check(
    "the panels show the workgroup and its statements",
    async () => {
      const panel = (request: object) => impl.monitoring.panel(handle, request, context());
      const { overview } = await panel({ panel: "overview" });
      const { slowQueries } = await panel({ panel: "slowQueries", limit: 50 });
      const { activeSessions } = await panel({ panel: "activeSessions", limit: 50 });
      return [overview.metrics.map(({ id }: Loose) => id), slowQueries.length > 5, activeSessions];
    },
    [["workgroup", "scan-limit", "running", "queued"], true, []],
  );
  await check(
    "a read-only connection refuses a write",
    async () => {
      const policy = { readOnly: false, sendsStatements: true, refuseWrites: true };
      const { handle: reader } = await open(connection, { policy });
      const said = await refusal(run(reader, "DROP TABLE people"));
      const { rows } = await run(reader, "SELECT 1 AS one");
      await impl.close(reader, context());
      return [said.endsWith("Nothing was sent."), rows];
    },
    [true, [[1]]],
  );
  await check(
    "a workgroup that is not there is refused at the open",
    () => refusal(open({ ...connection, workgroup: "nosuch" })),
    "Athena does not take the workgroup nosuch: WorkGroup is not found.",
  );
  await impl.close(handle, context());
}

/** What only Athena can answer, one line each: an answer is printed, not judged, but for what must hold. */
async function onAthena(): Promise<void> {
  const named = (name: string) => process.env[name] as string;
  const { ATHENA_SESSION_TOKEN: sessionToken, ATHENA_OUTPUT_LOCATION: outputLocation } = process.env;
  const connection = {
    host: named("ATHENA_HOST"),
    port: 443,
    user: named("ATHENA_ACCESS_KEY_ID"),
    password: named("ATHENA_SECRET_ACCESS_KEY"),
    workgroup: named("ATHENA_WORKGROUP"),
    database: named("ATHENA_DATABASE"),
    ...(sessionToken === undefined ? {} : { sessionToken }),
    ...(outputLocation === undefined ? {} : { outputLocation }),
  };
  const { handle, serverVersion } = await open(connection, { tls: { mode: "verify-system" } });
  console.log(`Amazon Athena, ${serverVersion}`);
  const { cautions } = await impl.testConnection.check(handle, context());
  const { containers } = await impl.objects.tree(handle, { action: "containers" }, context());
  console.log(`     data sources: ${containers.length}`);
  if (cautions.some(({ id }: Loose) => id === "no-scan-limit" || id === "workgroup-unread")) {
    failed += 1;
    console.log("FAIL the workgroup has no scan limit this key can read, so no statement is sent");
    return impl.close(handle, context());
  }
  const shown = async (what: string, statement: string) => {
    const answer = await run(handle, statement, 5).then(
      ({ columns, rows, warnings }: Loose) => ({
        columns,
        rows,
        warnings: warnings.map(({ message }: Loose) => message),
      }),
      (error: Error) => ({ refused: error.message }),
    );
    console.log(`     ${what}: ${JSON.stringify(answer)}`);
  };
  await check("a row is read under its name", async () => (await run(handle, "SELECT 1 AS one")).rows, [[1]]);
  await check("a semicolon at the end is taken", async () => (await run(handle, "SELECT 1 AS one;")).rows, [[1]]);
  await check(
    "a page over two requests",
    async () => (await run(handle, "SELECT n FROM UNNEST(sequence(1, 1500)) AS t(n)", 1_400)).rows.length,
    1_400,
  );
  await shown("VALUES", "VALUES (1, 'a')");
  await shown("EXPLAIN", "EXPLAIN SELECT 1");
  await shown("doubled and missing names", "SELECT 1 AS a, 2 AS a, 3");
  await shown("a row that repeats the names", "SELECT 'x' AS x");
  await shown(
    "the texts of the types",
    "SELECT X'00ff' b, ARRAY[1, NULL] a, MAP(ARRAY['k'], ARRAY[1]) m, ROW(1, 'x') r, REAL '1.5' f, DECIMAL '1.50' d, '' e, NULL n, nan() q, TIMESTAMP '2026-01-02 03:04:05.678 UTC' z",
  );
  await shown("a comment before a read", "/* a */ SELECT 1 AS one");
  await shown("a failure with its place", "SELECT nosuch");
  await check(
    "a cancel stops the statement",
    async () => {
      const long =
        "SELECT count(*) FROM UNNEST(sequence(1, 9000)) a(x), UNNEST(sequence(1, 9000)) b(y), UNNEST(sequence(1, 9000)) c(z)";
      const running = refusal(run(handle, long, 501, "long"));
      await new Promise((done) => setTimeout(done, 2_000));
      const started = performance.now();
      const { cancelled } = await impl.console.cancel(handle, { runId: "long" }, context());
      console.log(`     confirmed after ${Math.round(performance.now() - started)} ms: ${await running}`);
      return cancelled;
    },
    true,
  );
  return impl.close(handle, context());
}

console.log(`\n${runtime}`);
await (input.port === undefined ? onAthena() : onStandIn(input.port));
console.log(`${runtime}: ${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
