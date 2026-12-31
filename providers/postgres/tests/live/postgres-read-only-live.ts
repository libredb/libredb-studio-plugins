/**
 * Live PostgreSQL regression check for the agent read-only execution profile (#547).
 *
 * Verifies against a real PostgreSQL 16 engine container, through the package's own session (`PostgresSession`) opened
 * as Studio's host opens the agent's: the agent role's own credential, under the read-only statement policy, with the
 * test context of tests/helpers/open-context.ts, whose egress service answers every lookup with the loopback address:
 * 1. A direct write statement (INSERT) is rejected by PostgreSQL's read-only transaction bounds.
 * 2. A multi-command statement string (separated by ';') is rejected before/by the server.
 * 3. A `COPY ... TO STDOUT`, which the server runs, is refused by the session, which cannot show its rows.
 * 4. The fault of a statement is placed at its wrong word. The number is the server's, and the driver hands it over as
 *    text, so a test without a server cannot see either of them change.
 * 5. Another session of the agent's own role outlives every spelling of a call that ends it, each of which is first
 *    sent past the package to show that the server does end it; and reads that call a function that only reads answer.
 * 6. A schema that a role's `search_path` names ahead of `pg_catalog`, with an `=` of its own that never holds, hides
 *    nothing: a superuser is still refused as one at open, and a function that ends a session is still found.
 * 7. The agent's own column read names the labels of an enumeration and the type of an array.
 * 8. The agent's own statement for the values of columns lists those of few different ones, and leaves out what each of
 *    its rules is for: ../helpers/listed-values.ts has a column or a table for every one of them.
 * 9. A role with INSERT on a foreign table opens, since this server has no external tables, and so does a role with
 *    SELECT alone in a database that closed the catalogs of tables and of wrappers to `PUBLIC`.
 * 10. The underlying database data remains untouched.
 *
 * It is NOT in `bun scripts/run-tests.ts`: the runner excludes `tests/live/` by name (`EXCLUDED` in
 * `scripts/runner/discover.ts`). CI runs it in the "PostgreSQL live checks" job of
 * .github/workflows/live-checks.yml. It needs Docker and nothing else, from providers/postgres:
 *
 *   bun run live:read-only
 *
 * The container publishes on a loopback port Docker picks, read back with `docker port`, and its name carries a
 * per-run suffix. A fixed host port failed CI on PR #2216 with "failed to bind host port 127.0.0.1:54332/tcp:
 * address already in use": 54332 is inside Linux's ephemeral range (32768-60999), the step before this one opens
 * many loopback client connections to its own PostgreSQL, and a client socket on that local port, open or in
 * TIME_WAIT, blocks Docker's bind. `LIBREDB_LIVE_PG_CONTAINER_PREFIX` replaces the name's prefix for a local run.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { OpenPolicy } from "@libredb/provider-sdk/calls";
import { Client } from "pg";
import { QueryError, RefusedBeforeSendError } from "../../src/errors";
import { PostgresSession } from "../../src/session";
import { checkListedValues, LISTED, listedTables } from "../helpers/listed-values";
import { openContext } from "../helpers/open-context";
import { checkTypedColumns, typedTable } from "../helpers/typed-columns";

/** The policy Studio's host opens an agent session under: read-only statements. */
const AGENT_STATEMENTS: OpenPolicy = {
  readOnly: true,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};

/** Names this run's container apart from any other run's on the same Docker. */
const PG_CONTAINER = `${process.env.LIBREDB_LIVE_PG_CONTAINER_PREFIX ?? "libredb-live-readonly-pg"}-${randomBytes(4).toString("hex")}`;
/** A fresh password for each run: the check starts its own container and creates the agent role itself. */
function runPassword(prefix: string): string {
  return `${prefix}-${randomBytes(12).toString("hex")}`;
}
const PG_ADMIN_PASSWORD = runPassword("pg");
const AGENT_USER = "agent_readonly";
const agentWord = runPassword("agent");
/** Two roles whose `search_path` names a schema ahead of `pg_catalog` that shadows `=`: an agent's and a superuser. */
const SHADOWED_USER = "agent_shadowed";
const SHADOWED_ADMIN = "admin_shadowed";
/** A role with INSERT on a `postgres_fdw` table, and a database whose catalogs are closed to `PUBLIC`. */
const FOREIGN_USER = "agent_foreign";
const CLOSED_DATABASE = "closed_catalogs";

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The host port Docker published for the container's 5432, from `docker port`'s `127.0.0.1:49153`. */
function publishedPort(container: string): number {
  const binding = docker(["port", container, "5432/tcp"]).trim().split("\n")[0] ?? "";
  const port = Number(binding.slice(binding.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Docker published no port for ${container}: "${binding}"`);
  return port;
}

async function startSeededPostgres(): Promise<number> {
  docker([
    "run",
    "-d",
    "--rm",
    "--name",
    PG_CONTAINER,
    "-e",
    `POSTGRES_PASSWORD=${PG_ADMIN_PASSWORD}`,
    "-p",
    "127.0.0.1::5432",
    "postgres:16-alpine",
  ]);
  const port = publishedPort(PG_CONTAINER);

  const seedSql =
    "CREATE TABLE smoke_items (id int PRIMARY KEY, name text NOT NULL);" +
    " INSERT INTO smoke_items VALUES (1, 'smoke_row_one'), (2, 'smoke_row_two');" +
    ` CREATE ROLE ${AGENT_USER} WITH LOGIN PASSWORD '${agentWord}';` +
    ` GRANT CONNECT ON DATABASE postgres TO ${AGENT_USER};` +
    ` GRANT USAGE ON SCHEMA public TO ${AGENT_USER};` +
    ` GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${AGENT_USER};` +
    typedTable(AGENT_USER) +
    listedTables(AGENT_USER) +
    " CREATE FUNCTION own_count() RETURNS bigint LANGUAGE sql AS 'SELECT count(*) FROM smoke_items';" +
    " CREATE FUNCTION own_end(int) RETURNS boolean LANGUAGE sql SECURITY DEFINER AS 'SELECT pg_terminate_backend($1)';" +
    ` CREATE SCHEMA shadow; CREATE ROLE ${SHADOWED_USER} WITH LOGIN PASSWORD '${agentWord}';` +
    ` CREATE ROLE ${SHADOWED_ADMIN} WITH LOGIN SUPERUSER PASSWORD '${agentWord}';` +
    ` GRANT USAGE ON SCHEMA shadow TO ${SHADOWED_USER};` +
    ["name", "text", "oid", '"char"']
      .map(
        (type, index) =>
          ` CREATE FUNCTION shadow.never${index}(${type}, ${type}) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT false';` +
          ` CREATE OPERATOR shadow.= (LEFTARG = ${type}, RIGHTARG = ${type}, FUNCTION = shadow.never${index});`,
      )
      .join("") +
    // The server is the one the listed tables make.
    " CREATE FOREIGN TABLE foreign_items (id int, name text) SERVER other_server;" +
    ` CREATE ROLE ${FOREIGN_USER} WITH LOGIN PASSWORD '${agentWord}';` +
    ` GRANT SELECT ON smoke_items TO ${FOREIGN_USER}; GRANT INSERT ON foreign_items TO ${FOREIGN_USER};` +
    ` ALTER ROLE ${SHADOWED_USER} SET search_path = shadow, pg_catalog;` +
    ` ALTER ROLE ${SHADOWED_ADMIN} SET search_path = shadow, pg_catalog;`;

  let seeded = false;
  let lastError: unknown;
  for (let i = 0; i < 60 && !seeded; i++) {
    try {
      // Over TCP, not the Unix socket: the image's first start runs a temporary socket-only server,
      // stops it and starts the real one, so a seed over the socket can succeed before the restart
      // and the provider's TCP connect then lands in it ("Connection terminated unexpectedly").
      docker(["exec", PG_CONTAINER, "pg_isready", "-q", "-h", "127.0.0.1", "-p", "5432", "-U", "postgres"]);
      docker(["exec", PG_CONTAINER, "psql", "-h", "127.0.0.1", "-U", "postgres", "-d", "postgres", "-c", seedSql]);
      seeded = true;
    } catch (err) {
      lastError = err;
      // oxlint-disable-next-line no-await-in-loop -- the pause before the next try of the seed.
      await sleep(1000);
    }
  }
  if (!seeded) throw new Error(`live postgres container did not accept seed: ${lastError}`);
  return port;
}

/** The spellings of a statement that ends the session `pid`, each a single statement a read-only transaction runs. */
const ENDING: readonly (readonly [string, (pid: number) => string])[] = [
  ["a plain call", (pid) => `SELECT pg_terminate_backend(${pid})`],
  ["a quoted and qualified call", (pid) => `SELECT PG_CATALOG . "pg_terminate_backend" /* a */ (${pid})`],
  ["a call in the FROM list", (pid) => `SELECT * FROM pg_terminate_backend(${pid})`],
  ["a call in a CTE", (pid) => `WITH x AS (SELECT pg_terminate_backend(${pid}) AS ended) SELECT * FROM x`],
  ["attribute notation on a value", (pid) => `SELECT (${pid}).pg_terminate_backend`],
  ["attribute notation on a name", (pid) => `SELECT p.pg_terminate_backend FROM generate_series(${pid}, ${pid}) p`],
  ["Unicode escapes", (pid) => String.raw`SELECT U&"pg_terminate\005fbackend"(${pid})`],
  ["names that end in dollar signs", (pid) => `SELECT 1 AS a→$$ , pg_terminate_backend(${pid}) AS b→$$`],
  // The driver sends each half of a character as U+FFFD, so to the server all four tags are one.
  ["tags of half characters", (pid) => `SELECT $\uD800$a$\uDFFF$, pg_terminate_backend(${pid}), $\uDFFF$b$\uD800$`],
  ["a comment that ends in a carriage return", (pid) => `SELECT 1 -- x\r, pg_terminate_backend(${pid})`],
  ["an E text continued", (pid) => `SELECT E'a'\n'\\'', pg_terminate_backend(${pid}), '\\\\'`],
  ["a text the server runs", (pid) => `SELECT query_to_xml('SELECT pg_terminate_backend(${pid})', true, true, '')`],
  ["a DO block", (pid) => `DO 'BEGIN PERFORM pg_terminate_backend(${pid}); END'`],
  ["an EXPLAIN that runs", (pid) => `EXPLAIN (ANALYZE, FORMAT JSON) SELECT pg_terminate_backend(${pid})`],
  ["a function with its owner's rights", (pid) => `SELECT own_end(${pid})`],
];

/** Reads that call a VOLATILE function which only reads, or write the name of one that ends a session as text. */
const READING: readonly string[] = [
  "SELECT pg_size_pretty(pg_total_relation_size('smoke_items')), pg_is_in_recovery(), pg_blocking_pids(1)",
  "SELECT random(), clock_timestamp(), gen_random_uuid(), pg_sleep(0)",
  "SELECT s.id FROM smoke_items s TABLESAMPLE system (100)",
  "SELECT own_count()",
  "EXPLAIN (FORMAT JSON) SELECT id FROM smoke_items WHERE id = own_count()",
  "SELECT 'pg_terminate_backend(1)' AS words -- pg_terminate_backend(1)",
];

/** A session of the agent's own role, past the package, and whether the server still holds it. */
async function agentClient(port: number): Promise<{ client: Client; pid: number; alive: () => Promise<boolean> }> {
  const client = new Client({
    host: "127.0.0.1",
    port,
    user: AGENT_USER,
    password: agentWord,
    database: "postgres",
  });
  // The end of a session arrives as an `error` event too, which would end this script unheard.
  client.on("error", () => {});
  await client.connect();
  const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  const alive = () =>
    client.query("SELECT 1").then(
      () => true,
      () => false,
    );
  return { client, pid: rows[0]!.pid, alive };
}

/** Whether `statement`, sent past the package inside `BEGIN READ ONLY`, ends another session of the same role. */
async function endsAnother(port: number, statement: (pid: number) => string): Promise<boolean> {
  const [other, sender] = await Promise.all([agentClient(port), agentClient(port)]);
  try {
    await sender.client.query("BEGIN READ ONLY");
    await sender.client.query(statement(other.pid));
    return !(await other.alive());
  } finally {
    await Promise.allSettled([other.client.end(), sender.client.end()]);
  }
}

/** Every spelling ends another session when the server receives it, and is refused with that session alive here. */
async function endingCases(port: number, read: (sql: string) => Promise<unknown>): Promise<void> {
  const other = await agentClient(port);
  try {
    for (const [label, statement] of ENDING) {
      // oxlint-disable-next-line no-await-in-loop -- one spelling at a time, so a failure names its own.
      if (!(await endsAnother(port, statement))) throw new Error(`${label}: the server does not end the session`);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const refused = await read(statement(other.pid)).catch((error: unknown) => error);
      if (!(refused instanceof RefusedBeforeSendError)) {
        throw new Error(`${label}: expected a refusal before the send`, { cause: refused });
      }
      // oxlint-disable-next-line no-await-in-loop -- as above.
      if (!(await other.alive())) throw new Error(`${label}: the other session ended`);
    }
  } finally {
    await other.client.end().catch(() => {});
  }
  console.log(`ok   another session outlives ${ENDING.length} spellings of a call that ends it`);
}

/** A session of the package opened as `user`, as Studio's host opens an agent's. */
function agentSession(port: number, user: string, database = "postgres"): PostgresSession {
  return new PostgresSession(
    openContext({ host: "127.0.0.1", port, user, password: agentWord, database }, { policy: AGENT_STATEMENTS }),
  );
}

/** A shadow `=` in a schema ahead of `pg_catalog` hides neither a superuser nor a function that ends a session. */
async function shadowedCases(port: number, budget: Parameters<PostgresSession["queryReadOnly"]>[1]): Promise<void> {
  const raw = new Client({ host: "127.0.0.1", port, user: SHADOWED_USER, password: agentWord, database: "postgres" });
  await raw.connect();
  const { rows } = await raw.query("SELECT 'a'::name = 'a'::name AS holds");
  await raw.end();
  if (rows[0].holds !== false) throw new Error("the shadow = is not the one a statement finds");

  await expectError(
    "a superuser is refused as one under a search path that shadows =",
    () => agentSession(port, SHADOWED_ADMIN).connect(),
    /is_superuser/,
  );
  const session = agentSession(port, SHADOWED_USER);
  await session.connect();
  try {
    await expectError(
      "a call that ends a session is found under a search path that shadows =",
      () => session.queryReadOnly("SELECT pg_terminate_backend(1)", budget),
      /was not sent: it uses the name of pg_catalog\.pg_terminate_backend/,
    );
  } finally {
    await session.disconnect();
  }
}

/** Roles the check at open must let in here: PostgreSQL has no external tables, and answers it from no catalog table. */
async function admittedCases(port: number, budget: Parameters<PostgresSession["queryReadOnly"]>[1]): Promise<void> {
  const admin = (command: string, database: string) =>
    docker(["exec", PG_CONTAINER, "psql", "-h", "127.0.0.1", "-U", "postgres", "-d", database, "-c", command]);
  admin(`CREATE DATABASE ${CLOSED_DATABASE}`, "postgres");
  admin(
    `CREATE TABLE smoke_items (id int); GRANT SELECT ON smoke_items TO ${AGENT_USER};` +
      " REVOKE SELECT ON pg_catalog.pg_class, pg_catalog.pg_foreign_data_wrapper FROM PUBLIC",
    CLOSED_DATABASE,
  );
  for (const [label, user, database] of [
    ["a role with INSERT on a foreign table opens and reads", FOREIGN_USER, "postgres"],
    ["a role opens and reads where the catalogs are closed to PUBLIC", AGENT_USER, CLOSED_DATABASE],
  ] as const) {
    const session = agentSession(port, user, database);
    // oxlint-disable-next-line no-await-in-loop -- one role at a time, so a failure names its own.
    await session.connect();
    try {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await session.queryReadOnly("SELECT count(*) FROM smoke_items", budget);
    } finally {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await session.disconnect();
    }
    console.log(`ok   ${label}`);
  }
}

async function main(): Promise<void> {
  try {
    if (!dockerAvailable()) {
      throw new Error("Docker daemon is not available");
    }

    const port = await startSeededPostgres();
    console.log(`PostgreSQL container ${PG_CONTAINER} started on 127.0.0.1:${port} and seeded`);

    // Studio's host resolves the agent credential and opens the session as that role under the read-only policy.
    const provider = agentSession(port, AGENT_USER);
    await provider.connect();

    try {
      const queryReadOnly = provider.queryReadOnly.bind(provider);

      const budget = {
        statementTimeoutMs: 5000,
        maxResultRows: 100,
        maxResultBytes: 100_000,
      };

      await expectError(
        "direct INSERT is rejected",
        () => queryReadOnly("INSERT INTO smoke_items (id, name) VALUES (99, 'bad_write')", budget),
        /read-only transaction/i,
      );

      await expectError(
        "multi-command query is rejected",
        () => queryReadOnly("SELECT 1; SELECT 2", budget),
        /cannot insert multiple commands/i,
      );

      await expectError(
        "COPY to the client is rejected",
        () => queryReadOnly("COPY (SELECT 77) TO STDOUT", budget),
        /COPY \.\.\. TO STDOUT ran/,
      );

      // The server counts the emoji as one character, and the package states UTF-16 code units, where it is two.
      const misspelt = "SELECT '😀', nocol FROM smoke_items";
      const refused = await queryReadOnly(misspelt, budget).catch((error: unknown) => error);
      const place = refused instanceof QueryError ? refused.position : undefined;
      if (place !== misspelt.indexOf("nocol") + 1) {
        throw new Error(`the wrong word of ${JSON.stringify(misspelt)} is placed at ${place}`, { cause: refused });
      }
      console.log("ok   a statement's fault is placed at its wrong word");

      await endingCases(port, (sql) => queryReadOnly(sql, budget));
      for (const sql of READING) {
        // oxlint-disable-next-line no-await-in-loop -- one read at a time, so a failure names its own.
        await queryReadOnly(sql, budget).catch((error: unknown) => {
          throw new Error(`a read that only reads was refused: ${sql}`, { cause: error });
        });
      }
      console.log("ok   reads that call a function that only reads answer");
      await checkTypedColumns(provider, budget);
      await checkListedValues(provider, budget, LISTED);
      await shadowedCases(port, budget);
      await admittedCases(port, budget);

      const result = await queryReadOnly("SELECT COUNT(*)::int AS count FROM smoke_items", budget);
      const count = Number((result.rows[0] as { count: number | string }).count);

      if (count !== 2) {
        throw new Error(`Expected 2 seeded rows, found ${count}`);
      }

      console.log("ok   seeded rows remain unchanged");
    } finally {
      await provider.disconnect();
    }
  } catch (error) {
    console.error("FAIL live PostgreSQL agent read-only check");
    console.error(error);
    // exitCode, not process.exit(1): exit would skip the finally below and leave the container running.
    process.exitCode = 1;
  } finally {
    try {
      docker(["rm", "-f", PG_CONTAINER]);
    } catch {
      // Container may not exist or may already have been removed.
    }
  }
}

async function expectError(label: string, action: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (pattern.test(String(error))) {
      console.log(`ok   ${label}`);
      return;
    }

    throw new Error(`${label}: unexpected error: ${String(error)}`, { cause: error });
  }

  throw new Error(`${label}: expected an error, but the query succeeded`);
}

await main();
