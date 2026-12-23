/**
 * Live CockroachDB check of what an agent's read may call (`src/agent-read.ts`).
 *
 * CockroachDB speaks PostgreSQL's protocol and has a lexer, a grammar and a catalog of its own, and an agent's
 * statement is read by the package before the server sees it. So each spelling below of a call the package refuses is
 * first sent past the package, as the agent's own role inside `BEGIN READ ONLY`, where it has to answer the row that
 * only the function's owner may read; then the package has to refuse it before it is sent. The reads that have to go
 * on answering are sent too, among them the agent's own column read, whose types are compared, and its statement for the
 * values of columns, which lists none here, since `pg_stats` is empty.
 *
 * CI runs it in the "PostgreSQL live checks" job of .github/workflows/live-checks.yml. It starts and removes its own
 * container, so it needs Docker and nothing else:
 *
 *   bun run live:cockroachdb-read-only
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { OpenPolicy } from "@libredb/provider-sdk/calls";
import { Client } from "pg";
import { RefusedBeforeSendError } from "../../src/errors";
import { PostgresSession } from "../../src/session";
import { checkListedValues } from "../helpers/listed-values";
import { openContext } from "../helpers/open-context";
import { checkTypedColumns, typedTable } from "../helpers/typed-columns";

const IMAGE = "cockroachdb/cockroach:v26.4.1";
/** The policy Studio's host opens an agent session under: read-only statements. */
const AGENT_STATEMENTS: OpenPolicy = {
  readOnly: true,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};
const CONTAINER = `libredb-live-readonly-cockroachdb-${randomBytes(4).toString("hex")}`;
const AGENT_USER = "agent_readonly";
/** A role whose search path holds the server's internals, whose functions `pg_proc` leaves out. */
const INTERNALS_USER = "agent_internals";
const DATABASE = "defaultdb";
const HIDDEN = "for the owner alone";
/** What each of the seeded functions runs with its owner's rights. */
const READ = "SELECT note FROM hidden";
const BUDGET = { statementTimeoutMs: 5_000, maxResultRows: 100, maxResultBytes: 100_000 };

function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts the server on a loopback port Docker picks, seeds it, and answers that port. */
async function startSeeded(): Promise<number> {
  const limits = ["--memory", "3g", "--memory-swap", "3g"];
  const server = ["start-single-node", "--insecure", "--cache=256MiB", "--max-sql-memory=256MiB"];
  docker("run", "-d", "--rm", "--name", CONTAINER, ...limits, "-p", "127.0.0.1::26257", IMAGE, ...server);
  const seed =
    "CREATE TABLE items (id INT8 PRIMARY KEY); INSERT INTO items VALUES (1), (2);" +
    ` CREATE TABLE hidden (note STRING); INSERT INTO hidden VALUES ('${HIDDEN}');` +
    ["peek", "pick", '"pück"']
      .map((name) => ` CREATE FUNCTION ${name}() RETURNS STRING LANGUAGE SQL VOLATILE SECURITY DEFINER AS '${READ}';`)
      .join("") +
    ` CREATE USER ${AGENT_USER}; GRANT SELECT ON items TO ${AGENT_USER};` +
    typedTable(AGENT_USER) +
    ` CREATE USER ${INTERNALS_USER}; GRANT SELECT ON items TO ${INTERNALS_USER};` +
    ` ALTER ROLE ${INTERNALS_USER} SET search_path = crdb_internal, public;`;
  let failure: unknown;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      docker("exec", CONTAINER, "./cockroach", "sql", "--insecure", "-d", DATABASE, "-e", seed);
      const binding = docker("port", CONTAINER, "26257/tcp").trim().split("\n")[0] ?? "";
      return Number(binding.slice(binding.lastIndexOf(":") + 1));
    } catch (error) {
      failure = error;
      // oxlint-disable-next-line no-await-in-loop -- the pause before the next try of the seed.
      await sleep(500);
    }
  }
  throw new Error("the CockroachDB container did not accept the seed", { cause: failure });
}

/** The spellings of a call of a seeded function: of `peek` by its name or by its number `id`, of the others by a name. */
function peeking(id: string): readonly (readonly [string, string])[] {
  return [
    ["a plain call", "SELECT peek()"],
    ["a quoted and qualified call", 'SELECT public . "peek" /* a */ ()'],
    ["its number", `SELECT [FUNCTION ${id}]()`],
    ["its number, with comments and other letters", `SELECT [ /* a */ FuNcT\u0130oN ${id} ] /* b */ ()`],
    ["its number in the FROM list", `SELECT * FROM [FUNCTION ${id}]()`],
    // The server takes a "schema.name" in one pair of quotes for its own function of that schema. This one answers
    // the value it sets.
    ["a schema and a name in quotes", `SELECT "pg_catalog.set_config"('application_name', '${HIDDEN}', true)`],
    // It folds a dotless i to an i, and composes a letter and its mark, in quotes too.
    ["a dotless i for an i", "SELECT p\u0131ck()"],
    ["a letter and its mark apart, in quotes", 'SELECT public."pu\u0308ck"()'],
    ["what PostgreSQL reads as a comment", "SELECT '{}'::jsonb #--NULL, peek()"],
    // The driver sends each half of a character as U+FFFD, so to the server all four tags are one.
    ["tags of half characters", "SELECT $\uD800$a$\uDFFF$, peek(), $\uDFFF$b$\uD800$"],
    ["a comment that a carriage return does not end", "SELECT 1 -- '\r x\n, peek() -- '"],
  ];
}

/** Reads that have to answer. */
const READING: readonly string[] = [
  "SELECT count(*) AS n FROM items WHERE id IN (1, 2)",
  "SELECT version(), gen_random_uuid(), cluster_logical_timestamp(), unique_rowid(), log(10)",
  "SELECT ARRAY[1, 2][1], (ARRAY[3])[1], $$ peek() $$, 'peek()' -- peek()",
  "EXPLAIN SELECT id FROM items WHERE id = 1",
];

/** Under a search path with the internals in it a read with no name before a parenthesis answers, and any other is refused. */
async function checkInternals(connection: { host: string; port: number; database: string }): Promise<void> {
  const session = new PostgresSession(
    openContext({ ...connection, user: INTERNALS_USER, password: "unused" }, { policy: AGENT_STATEMENTS }),
  );
  await session.connect();
  try {
    await session.queryReadOnly("SELECT i.id FROM public.items AS i", BUDGET);
    const refused = await session.queryReadOnly("SELECT cluster_id()", BUDGET).catch((error: unknown) => error);
    if (!(refused instanceof RefusedBeforeSendError) || !refused.message.includes("search path")) {
      throw new Error("expected a refusal by the search path before the send", { cause: refused });
    }
    console.log("ok   a call under a search path with crdb_internal in it is refused");
  } finally {
    await session.disconnect();
  }
}

async function check(port: number): Promise<void> {
  const connection = { host: "127.0.0.1", port, user: AGENT_USER, database: DATABASE };
  const raw = new Client(connection);
  await raw.connect();
  const session = new PostgresSession(openContext({ ...connection, password: "unused" }, { policy: AGENT_STATEMENTS }));
  await session.connect();
  try {
    const { rows } = await raw.query("SELECT oid::INT8 AS id FROM pg_catalog.pg_proc WHERE proname = 'peek'");
    const spellings = peeking(String(rows[0].id));
    for (const [label, sql] of spellings) {
      // oxlint-disable-next-line no-await-in-loop -- one spelling at a time, so a failure names its own.
      await raw.query("BEGIN READ ONLY");
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const answer = await raw.query({ text: sql, rowMode: "array" });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await raw.query("ROLLBACK");
      if (!answer.rows.flat().includes(HIDDEN)) throw new Error(`${label}: the server does not call the function`);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const refused = await session.queryReadOnly(sql, BUDGET).catch((error: unknown) => error);
      if (!(refused instanceof RefusedBeforeSendError)) {
        throw new Error(`${label}: expected a refusal before the send`, { cause: refused });
      }
    }
    console.log(`ok   ${spellings.length} spellings of a call that reads for its owner are refused`);
    for (const sql of READING) {
      // oxlint-disable-next-line no-await-in-loop -- one read at a time, so a failure names its own.
      await session.queryReadOnly(sql, BUDGET).catch((error: unknown) => {
        throw new Error(`a read that only reads was refused: ${sql}`, { cause: error });
      });
    }
    console.log(`ok   ${READING.length} reads answer`);
    await checkTypedColumns(session, BUDGET);
    await checkListedValues(session, BUDGET, []);
    await checkInternals(connection);
  } finally {
    await session.disconnect();
    await raw.end();
  }
}

try {
  const port = await startSeeded();
  console.log(`CockroachDB container ${CONTAINER} (${IMAGE}) started on 127.0.0.1:${port} and seeded`);
  await check(port);
} catch (error) {
  console.error("FAIL live CockroachDB agent read-only check");
  console.error(error);
  // exitCode, not process.exit(1): exit would skip the finally below and leave the container running.
  process.exitCode = 1;
} finally {
  try {
    docker("rm", "-f", CONTAINER);
  } catch {
    // The container may never have started.
  }
}
