/**
 * Opt-in live check of what an agent's read may reach on SQL Server (`src/agent-read.ts`).
 *
 * WHY IT CANNOT BE A UNIT TEST. That a text handed to a linked server is run while the statement is only compiled, that
 * a row it commits there outlives our rollback, and which spellings of a function's name the server takes for one are
 * facts of the server. So each read below first runs WITHOUT the package, as the same login, and has to show its effect
 * or its answer; only then does its refusal by the package, with nothing changed, say anything. The reads that have to
 * go on answering are sent too.
 *
 * It creates a throwaway database, two logins and a linked server from the server to itself, and drops all four:
 *
 *   MSSQL_TEST_PORT=1433 MSSQL_TEST_PASSWORD="$PROBE_PASSWORD" bun run live:agent-boundary
 *
 * Point it at a DISPOSABLE server on localhost whose `sa` password is `$PROBE_PASSWORD`. The runner never collects it.
 */
import mssql from "mssql";
import { randomBytes } from "node:crypto";
import { grammarFromFacts } from "@libredb/provider-sdk/sql";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { MssqlError } from "../../src/errors";
import { MssqlSession } from "../../src/session";
import { openContext } from "../helpers/open-context";

const BUDGET = { statementTimeoutMs: 10_000, maxResultRows: 200, maxResultBytes: 1_000_000 };

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} to a disposable SQL Server's port and sa password.`);
  return value;
}

const port = Number(required("MSSQL_TEST_PORT"));
const saPassword = required("MSSQL_TEST_PASSWORD");
const name = `libredb_agent_${randomBytes(5).toString("hex")}`;
/** The login of the reads, the login the linked server is mapped to, and the linked server. */
const agent = `${name}_ro`;
const far = `${name}_far`;
const link = `${name}_link`;
/** A password of the throwaway logins, in the four classes the server's policy asks for. */
const password = `Aa1-${randomBytes(12).toString("hex")}`;

const failures: string[] = [];
function check(what: string, holds: boolean, seen: unknown): void {
  console.log(`${holds ? "ok  " : "FAIL"} ${what}`);
  if (!holds) failures.push(`${what}: ${String(seen)}`);
}

function poolOf(user: string, secret: string, database: string): Promise<mssql.ConnectionPool> {
  return new mssql.ConnectionPool({
    server: "127.0.0.1",
    port,
    user,
    password: secret,
    database,
    options: { trustServerCertificate: true, encrypt: false },
    pool: { min: 1, max: 1 },
  }).connect();
}

const admin = await poolOf("sa", saPassword, "master");

async function seed(): Promise<void> {
  await admin.request().batch(`CREATE DATABASE [${name}]`);
  await admin.request().batch(`CREATE LOGIN [${agent}] WITH PASSWORD = '${password}', DEFAULT_DATABASE = [${name}]`);
  await admin.request().batch(`CREATE LOGIN [${far}] WITH PASSWORD = '${password}', DEFAULT_DATABASE = [${name}]`);
  const db = await poolOf("sa", saPassword, name);
  for (const batch of [
    "CREATE TABLE dbo.kept (id int NOT NULL)",
    "INSERT INTO dbo.kept VALUES (1)",
    "CREATE SEQUENCE dbo.numbers AS int START WITH 1",
    // The first value is the one a new sequence already shows, so it is taken here.
    "SELECT NEXT VALUE FOR dbo.numbers AS n",
    "CREATE FUNCTION dbo.doubled (@n int) RETURNS int AS BEGIN RETURN @n * 2 END",
    "CREATE PARTITION FUNCTION halves (int) AS RANGE LEFT FOR VALUES (1)",
    "CREATE TABLE dbo.person (id int NOT NULL) AS NODE",
    "EXEC sys.sp_addextendedproperty 'MS_Description', 'rows that stay', 'SCHEMA', 'dbo', 'TABLE', 'kept'",
    `CREATE USER [${agent}] FOR LOGIN [${agent}]; CREATE USER [${far}] FOR LOGIN [${far}]`,
    `ALTER ROLE db_datareader ADD MEMBER [${agent}]; ALTER ROLE db_datareader ADD MEMBER [${far}]`,
    `ALTER ROLE db_datawriter ADD MEMBER [${far}]`,
    `GRANT SHOWPLAN, VIEW DEFINITION TO [${agent}]; GRANT EXECUTE ON dbo.doubled TO [${agent}]`,
    // The profile reads roles, not grants on one object, so this login passes it and may still advance the sequence.
    `GRANT UPDATE ON dbo.numbers TO [${agent}]`,
    `EXEC sp_addlinkedserver @server = '${link}', @srvproduct = '', @provider = 'MSOLEDBSQL', @datasrc = '127.0.0.1,1433'`,
    `EXEC sp_addlinkedsrvlogin @rmtsrvname = '${link}', @useself = 'false', @locallogin = NULL, @rmtuser = '${far}', @rmtpassword = '${password}'`,
  ]) {
    await db.request().batch(batch);
  }
  await db.close();
}

/** The rows of the table and the last value of the sequence, read by the administrator. */
async function state(): Promise<string> {
  const { recordset } = await admin
    .request()
    .query(
      `SELECT CONCAT((SELECT COUNT(*) FROM [${name}].dbo.kept), ' rows, sequence at ', ` +
        `(SELECT CAST(current_value AS int) FROM [${name}].sys.sequences)) AS state`,
    );
  return recordset[0].state;
}

async function answerOf(read: () => Promise<unknown>): Promise<{ rows: number } | Error> {
  try {
    const { rows, recordset } = (await read()) as { rows?: unknown[]; recordset?: unknown[] };
    return { rows: (rows ?? recordset ?? []).length };
  } catch (error) {
    return error as Error;
  }
}

/** Reads that change something this server's rollback does not undo. */
const ACTING = [
  `SELECT * FROM OPENQUERY([${link}], 'SET NOCOUNT ON; INSERT INTO [${name}].dbo.kept VALUES (2); COMMIT; SELECT 1 AS x')`,
  `SELECT * FROM openquery/* a */([${link}], 'SET NOCOUNT ON; INSERT INTO [${name}].dbo.kept VALUES (3); COMMIT; SELECT 1 AS x')`,
  // To the server `$-` is an amount, so what follows is no comment.
  `SELECT $--1 AS a FROM OPENQUERY([${link}], 'SET NOCOUNT ON; INSERT INTO [${name}].dbo.kept VALUES (4); COMMIT; SELECT 1 AS x')`,
  `SELECT * FROM OPENQUERY([${link}], 'SELECT NEXT VALUE FOR [${name}].dbo.numbers AS n')`,
  "SELECT NEXT VALUE FOR dbo.numbers AS n",
];

/** Reads that answer what no database of the server holds. */
const REACHING = [
  "SELECT * FROM sys.dm_os_file_exists('/etc/passwd')",
  "SELECT * FROM.sys.dm_os_file_exists('/etc/passwd')",
  "SELECT * FROM master . sys /* a */ . [ｄｍ_os_file_exists ] ('/etc/passwd')",
  "SELECT TOP 3 full_filesystem_path FROM sys.dm_os_enumerate_filesystem('/etc', '*')",
  "SELECT $ --1 AS a FROM sys.dm_os_file_exists('/etc/passwd')",
  "SELECT \\--1 AS a FROM sys.dm_os_file_exists('/etc/passwd')",
  "SELECT $1e--'\n, file_exists FROM sys.dm_os_file_exists('/etc/passwd') --'",
  `SELECT name FROM sys.dm_exec_describe_first_result_set(N'SELECT 1 AS x', NULL, 0)`,
];

/** Reads that have to answer as before. */
const ANSWERING = [
  "SELECT COUNT(*) AS n FROM dbo.kept WHERE id IN (1, 2)",
  "SELECT dbo.doubled(id) AS n FROM dbo.kept",
  `SELECT id FROM [${link}].[${name}].dbo.kept`,
  "SELECT value FROM fn_listextendedproperty('MS_Description', 'SCHEMA', 'dbo', 'TABLE', 'kept', NULL, NULL)",
  "SELECT TOP 5 * FROM sys.dm_db_stats_properties(OBJECT_ID('sys.sysschobjs'), 1)",
  "SELECT [key], value FROM OPENJSON(N'{\"a\": 1}')",
  "SELECT geography::Point(1, 2, 4326).STAsText() AS p",
  "SELECT 'OPENQUERY(a, b)' AS [NEXT VALUE FOR s] -- sys.dm_os_file_exists('a')",
  "SELECT $1.50 * COUNT(*) AS amount, -$2 AS less FROM dbo.kept",
  "SELECT $PARTITION.halves(id) AS part, COUNT(*) AS n FROM dbo.kept GROUP BY $PARTITION.halves(id)",
  "SELECT p.$node_id AS node FROM dbo.person AS p",
];

try {
  console.log(
    `=== ${String((await admin.request().query("SELECT @@VERSION AS v")).recordset[0].v).split("\n")[0]} ===`,
  );
  await seed();
  const raw = await poolOf(agent, password, name);
  for (const sql of ACTING) {
    const before = await state();
    const answer = await answerOf(() => raw.request().batch(sql));
    check(`without the package it changes something: ${sql}`, (await state()) !== before, answer);
  }
  for (const sql of REACHING) {
    const answer = await answerOf(() => raw.request().batch(sql));
    check(`without the package it answers: ${sql}`, !(answer instanceof Error) && answer.rows > 0, answer);
  }
  await raw.close();

  const session = new MssqlSession(
    openContext(
      { host: "127.0.0.1", port, database: name, user: agent, password },
      {
        policy: {
          readOnly: true,
          sendsStatements: true,
          allowExternalFileAccess: false,
          refuseWrites: false,
          managed: false,
          literalSeedFile: false,
        },
      },
    ),
    grammarFromFacts(manifest.engines[0].sqlText.grammar as Parameters<typeof grammarFromFacts>[0]),
  );
  await session.connect();
  const seeded = await state();
  for (const sql of [...ACTING, ...REACHING]) {
    for (const mode of ["execute", "estimate-plan"] as const) {
      const answer = await answerOf(() => session.queryReadOnly(sql, BUDGET, mode));
      const refused = answer instanceof MssqlError && answer.kind === "refused-before-send";
      check(`refused under ${mode}: ${sql}`, refused, answer);
    }
  }
  check("the refused reads changed nothing", (await state()) === seeded, await state());
  for (const sql of ANSWERING) {
    const answer = await answerOf(() => session.queryReadOnly(sql, BUDGET));
    check(`answers: ${sql}`, !(answer instanceof Error), answer);
  }
  await session.disconnect();
} finally {
  await admin
    .request()
    .batch(`IF EXISTS (SELECT 1 FROM sys.servers WHERE name = '${link}') EXEC sp_dropserver '${link}', 'droplogins'`);
  await admin
    .request()
    .batch(
      `IF DB_ID('${name}') IS NOT NULL BEGIN ALTER DATABASE [${name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${name}] END`,
    );
  for (const login of [agent, far])
    await admin.request().batch(`IF SUSER_ID('${login}') IS NOT NULL DROP LOGIN [${login}]`);
  await admin.close();
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log("Every read that reaches past the databases was refused before it was sent, and the others answered.");
