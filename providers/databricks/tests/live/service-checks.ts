/**
 * What only Databricks can answer, asked with the built bundle on a warehouse of the caller's. An answer is described
 * and mostly not judged: a state, a count, a time, a code. No name of the caller's is printed, and databricks-live.ts
 * takes out of each line what might still hold one.
 *
 * It creates nothing: the one statement that would is sent with a token for reads alone, and what it made is dropped
 * where Databricks runs it all the same. Every statement starts the warehouse where it is stopped.
 */
import { readFileSync, rmSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { Loose } from "./calls";

// Named with its ending, as Node.js needs it.
const { checks, context, open, refusal, run, runtime, stopsOnSignal } = (await import(
  new URL("./calls.ts", import.meta.url).href
)) as typeof import("./calls");
const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Loose;
// It holds the token and the secret, so it is gone before anything is asked.
rmSync(process.argv[2] as string);
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as Loose;
const { impl } = record;
const { host, warehouseId, connection, principal } = input;
const { check, counted } = checks();
const say = (what: string, answer: unknown): void => console.log(`     ${what}: ${JSON.stringify(answer)}`);
const after = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Reply {
  readonly status: number;
  readonly body: Loose;
}

/** Asks Databricks itself, past the package; a redirect is an error, so a token goes to this host alone. */
async function ask(method: string, path: string, token: string, body?: object): Promise<Reply> {
  const response = await fetch(`https://${host}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

/** What a refusal is, without its words, which name the principal. */
const shape = ({ status, body }: Reply) => ({
  status,
  code: body.error_code ?? body.error,
  state: body.status?.state,
  sqlState: body.status?.sql_state,
  fields: Object.keys(body).sort(),
});
/** The class at the head of Databricks' words, and whether they name a place. */
const wordsOf = (message: string) => ({
  class: /\[[A-Z0-9_.]+\]/.exec(message)?.[0] ?? null,
  place: /line \d+|pos \d+/.test(message),
  length: message.length,
});

const warehouse = async (): Promise<Loose> =>
  (await ask("GET", `/api/2.0/sql/warehouses/${warehouseId}`, connection.password)).body;

console.log(`\n${runtime}, on Databricks`);
const { handle } = await open(impl, connection);
stopsOnSignal(() => impl.close(handle, context()));
try {
  await withoutAStatement();
  await theFirstStatement();
  if (principal === undefined) console.log("     a token for reads alone: not run, no service principal was given");
  else await aTokenForReads();
  await stops();
  await values();
  await largeResults();
  await failures();
  await theLists();
  await sessions();
  await wrongAnswers();
} finally {
  await impl.close(handle, context());
}
console.log(`${runtime}: ${counted.passed} passed, ${counted.failed} failed`);
process.exitCode = counted.failed === 0 ? 0 : 1;

async function withoutAStatement(): Promise<void> {
  const { state: before, auto_stop_mins: idle } = await warehouse();
  if (idle === 0) throw new Error("This warehouse never stops by itself. Give it an auto-stop, or name another one.");
  const tree = (request: object) => impl.objects.tree(handle, request, context());
  const { containers: catalogs } = await tree({ action: "containers" });
  say("catalogs", catalogs.length);
  const samples = catalogs.find(({ name }: Loose) => name === "samples");
  if (samples === undefined) console.log("     samples.nyctaxi: not run, the catalog is not there");
  else {
    const container = ["samples", "nyctaxi"];
    say("the kinds in samples.nyctaxi", (await tree({ action: "count", container })).counts);
    const described = await tree({ action: "describe", path: [...container, "trips"], kind: "table" });
    say("the columns of its trips", described.detail.columns);
    const { parts } = await impl.objects.source(handle, { path: [...container, "trips"], kind: "table" }, context());
    say("the members of its description", Object.keys(JSON.parse(parts[0].text)));
  }
  const count = async (panel: string) => {
    const answer = await impl.monitoring.panel(handle, { panel, limit: 50 }, context());
    return panel === "overview" ? answer.overview.metrics.map(({ id }: Loose) => id) : answer[panel].length;
  };
  say("the overview", await count("overview"));
  say("slow and running statements", [await count("slowQueries"), await count("activeSessions")]);
  const states = [before, (await warehouse()).state];
  say("the warehouse before and after", states);
  if (before === "STOPPED") await check("the tree and the panels leave it stopped", async () => states[1], "STOPPED");
}

async function theFirstStatement(): Promise<void> {
  const { failed } = counted;
  const started = performance.now();
  // A pro or a classic warehouse takes about four minutes to start.
  await check("a row", async () => (await run(impl, handle, "SELECT 1 AS one;", { ms: 600_000 })).rows, [[1]]);
  say("milliseconds to it, a start of the warehouse among them", Math.round(performance.now() - started));
  if (counted.failed > failed) throw new Error("The first statement gave no row, so no other is sent.");
}

async function aTokenForReads(): Promise<void> {
  const form = (scope: string) => new URLSearchParams({ grant_type: "client_credentials", scope }).toString();
  const minted = async (scope: string): Promise<string> => {
    const response = await fetch(`https://${host}/oidc/v1/token`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${principal.user}:${principal.password}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: form(scope),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await response.json().catch(() => ({}))) as Loose;
    say(`the token endpoint for ${scope}`, { status: response.status, error: body.error, lives: body.expires_in });
    return body.access_token ?? "";
  };
  const [restricted, ordinary] = [await minted("sql:restricted-query"), await minted("sql unity-catalog:read")];
  if (restricted === "") return;
  const start = (statement: string) =>
    ask("POST", "/api/2.0/sql/statements/", restricted, {
      statement,
      warehouse_id: warehouseId,
      wait_timeout: "0s",
      on_wait_timeout: "CONTINUE",
    });
  const started = await start("SELECT 1");
  say("a read started with it", shape(started));
  const path = `/api/2.0/sql/statements/${started.body.statement_id}`;
  await after(3_000);
  say("its state asked with it", shape(await ask("GET", path, restricted)));
  say("its state asked with the ordinary one", shape(await ask("GET", path, ordinary)));
  say("its first part asked with it", shape(await ask("GET", `${path}/result/chunks/0`, restricted)));
  say("a stop sent with it", shape(await ask("POST", `${path}/cancel`, restricted)));

  const schema = `libredb_live_${crypto.randomUUID().replaceAll("-", "")}`;
  const write = await start(`CREATE SCHEMA ${schema}`);
  const written = () => ask("GET", `/api/2.0/sql/statements/${write.body.statement_id}`, ordinary);
  let ended = await written();
  for (let nth = 0; nth < 30 && ["PENDING", "RUNNING"].includes(ended.body.status?.state); nth += 1) {
    // oxlint-disable-next-line no-await-in-loop -- its end is waited for, since a clean-up before it would find nothing.
    await after(2_000);
    // oxlint-disable-next-line no-await-in-loop -- the same.
    ended = await written();
  }
  say("a write started with it", [shape(write), shape(ended)]);
  const refused = write.status !== 200 || ended.body.status?.state === "FAILED";
  await check("nothing was created", async () => refused, true);
  if (!refused) {
    say("the clean-up", await refusal(run(impl, handle, `DROP SCHEMA IF EXISTS ${schema}`)));
  }
  await check(
    "a read-only service principal reads through the package",
    async () => {
      const { handle: reader } = await open(impl, principal, { refuseWrites: true });
      const { rows } = await run(impl, reader, "SELECT 1 AS one").finally(() => impl.close(reader, context()));
      return rows;
    },
    [[1]],
  );
}

/** Twenty stops, five in each order a cancel and an ended signal can come in. */
async function stops(): Promise<void> {
  const mark = `libredb live ${crypto.randomUUID()}`;
  const since = Date.now();
  const said = new Map<string, number>();
  const times: number[] = [];
  for (let at = 0; at < 20; at += 1) {
    const aborter = new AbortController();
    const [order, runId] = [at % 4, `stop-${at}`];
    const text = `SELECT sum(hash(id)) AS s FROM range(1000000000000) -- ${mark}`;
    const running = refusal(run(impl, handle, text, { runId, signal: aborter.signal }));
    // oxlint-disable-next-line no-await-in-loop -- one stop after the other, each at another moment of its run.
    await after(100 * at);
    const started = performance.now();
    const cancel = () => impl.console.cancel(handle, { runId }, context());
    if (order === 2 || order === 3) aborter.abort();
    const cancelled = order === 3 ? undefined : cancel();
    if (order === 1) aborter.abort();
    // oxlint-disable-next-line no-await-in-loop -- the same.
    await cancelled;
    // oxlint-disable-next-line no-await-in-loop -- the same.
    const words = (await running).replace(/Its id is .*$/, "");
    times.push(Math.round(performance.now() - started));
    said.set(words, (said.get(words) ?? 0) + 1);
  }
  say("twenty stops", Object.fromEntries(said));
  say("milliseconds to each", times);
  // Query History is behind by a moment.
  await after(5_000);
  const query = new URLSearchParams({
    "filter_by.warehouse_ids": warehouseId,
    "filter_by.query_start_time_range.start_time_ms": String(since),
    max_results: "100",
  });
  const { body } = await ask("GET", `/api/2.0/sql/history/queries?${query}`, connection.password);
  const states = new Map<string, number>();
  for (const { query_text, status } of body.res ?? []) {
    if (String(query_text).includes(mark)) states.set(status, (states.get(status) ?? 0) + 1);
  }
  say("what Query History says of them", Object.fromEntries(states));
  const live = ["QUEUED", "STARTED", "COMPILING", "COMPILED", "RUNNING"].filter((state) => states.has(state));
  await check("Query History names them, and none runs", async () => [states.size > 0, live], [true, []]);
}

async function values(): Promise<void> {
  const statement = `SELECT CAST(9223372036854775807 AS BIGINT) AS big, CAST(1.10 AS DECIMAL(38,2)) AS dec, CAST('NaN' AS DOUBLE) AS nan,
    TIMESTAMP '2026-01-02 03:04:05.123456' AS ts, TIMESTAMP_NTZ '2026-01-02 03:04:05.123456' AS ntz, DATE '2026-01-02' AS d,
    X'00FF' AS bin, array(1, NULL) AS arr, map('k', 1) AS m, named_struct('a', 1, 'b', 'x') AS st,
    parse_json('{"a": 1}') AS v, INTERVAL 1 DAY AS i, true AS yes, '' AS empty, NULL AS nothing, 1 AS same, 2 AS same`;
  const { columns, rows } = await run(impl, handle, statement);
  columns.forEach(({ name, type }: Loose, at: number) => say(`${name} (${type})`, rows[0][at]));
}

async function largeResults(): Promise<void> {
  const wide = "SELECT id, repeat('x', 1000) AS x FROM range(100000)";
  say("100 MB without a limit", (await refusal(run(impl, handle, wide, { limit: null }))).slice(0, 300));
  await check("the same with a page of 501", async () => (await run(impl, handle, wide)).rows.length, 501);
  await check(
    "two million rows over their parts, each once",
    async () => {
      const { rows } = await run(impl, handle, "SELECT id FROM range(2000000)", { limit: null });
      return [rows.length, new Set(rows.map(([id]: Loose) => id)).size];
    },
    [2_000_000, 2_000_000],
  );
}

async function failures(): Promise<void> {
  for (const statement of ["SELEC 1", "SELECT * FROM libredb_live_no_such_table", "SELECT CAST('x' AS INT)"]) {
    // oxlint-disable-next-line no-await-in-loop -- one failure after the other.
    say(statement, wordsOf(await refusal(run(impl, handle, statement))));
  }
}

async function theLists(): Promise<void> {
  const { rows } = await run(impl, handle, "SHOW SYSTEM FUNCTIONS", { limit: null });
  const known = new Set(input.functions as string[]);
  const names = rows.map(([name]: Loose) => String(name).toLowerCase());
  say("functions of Databricks", names.length);
  say(
    "those the read-only check does not know",
    names.filter((name: string) => !known.has(name)),
  );
}

async function sessions(): Promise<void> {
  const { warnings } = await run(impl, handle, "USE SCHEMA information_schema").catch((error: Error) => ({
    warnings: [error.message.slice(0, 80)],
  }));
  say("USE SCHEMA", warnings);
  const { rows } = await run(impl, handle, "SELECT current_schema() = 'information_schema' AS carried");
  say("it reached the next statement", rows[0][0]);
}

async function wrongAnswers(): Promise<void> {
  const nobody = "a-token-nobody-was-given";
  say("a wrong token", shape(await ask("GET", `/api/2.0/sql/warehouses/${warehouseId}`, nobody)));
  const missing = "0".repeat(16);
  say(
    "a warehouse that is not there",
    shape(await ask("GET", `/api/2.0/sql/warehouses/${missing}`, connection.password)),
  );
  say(
    "a schema that is not there",
    shape(await ask("GET", "/api/2.1/unity-catalog/schemas?catalog_name=libredb_none", connection.password)),
  );
}
