/**
 * Opt-in live check for a connection that names no database: does a real server list its containers, does each
 * listed name open the container it names, and is a user who may not list told so?
 *
 * WHY THIS EXISTS, AND WHY IT CANNOT BE A UNIT TEST. The suite's stand-in answers what its author wrote. Which
 * service the listener opens where none is named, what `V$PDBS` shows to whom, and which name opens a pluggable
 * database are the server's and the listener's to say.
 *
 * It creates the pluggable databases `LDB_OPEN`, opened, and `LDB_SHUT`, left closed, and three common users who may
 * sign in everywhere: `C##LDB_NONE` with nothing more, `C##LDB_VIEW` with SELECT on `SYS.V_$PDBS` alone, and
 * `C##LDB_LIST` with that and the CONTAINER_DATA the refusal names. Then it checks:
 *
 *  - with no service named, SYSTEM and `C##LDB_LIST` read the root first, `FREEPDB1` and `LDB_OPEN`, and neither
 *    `LDB_SHUT` nor the seed;
 *  - each listed name, written into Database Name, opens the container it names;
 *  - `C##LDB_NONE` and `C##LDB_VIEW` are refused the list, the second of whom the server answers with no row and no error;
 *  - a statement on the unnamed session is refused, and a user of `LDB_OPEN` alone is told where to sign in;
 *  - `FREEPDB1` in Service Name alone, or in Database Name alone, opens it and lists its schemas;
 *  - once a service `ORCL` runs in `LDB_OPEN`, the unnamed connection lists `ORCL` alone and its statements run there.
 *
 * It is NOT in `bun run test`: the runner excludes `tests/live/` by name. Point it at a DISPOSABLE Oracle Free whose
 * listener has a default service and knows no `ORCL`, as `gvenzl/oracle-free` comes. It refuses to start where one of
 * its names exists, and drops all of them when it ends, also where a check failed. From the repository root, with a
 * password made up for the run, which the image sets for SYS and SYSTEM alike:
 *
 *   docker run --rm -d --name server-level --memory 4g --cpus=2 -e ORACLE_PASSWORD=<password> \
 *     -p 127.0.0.1:1521:1521 gvenzl/oracle-free:slim
 *   ORACLE_TEST_PORT=1521 ORACLE_TEST_PASSWORD=<password> bun run --cwd providers/oracle live:server-level
 *   docker rm -fv server-level
 *
 * The first start of the image takes about a minute, and until then the script fails to connect. Where the root has a
 * `DB_DOMAIN`, the listener writes it after every service name, so its `DEFAULT_SERVICE_LISTENER` has to carry it too,
 * the names expected here do, and the last check is left out: no service is then called `ORCL` alone.
 *
 * It prints each check on its own line and exits non-zero when any fails.
 */
import type { OpenContext } from "@libredb/provider-sdk/calls";
import oracledb from "oracledb";
import { randomBytes } from "node:crypto";
import { OracleSession } from "../../src/session";
import { ORACLE_TEST_GRAMMAR } from "../helpers/grammar";
import { openContext } from "../helpers/open-context";

const HOST = "127.0.0.1";
const DATABASES = ["LDB_OPEN", "LDB_SHUT"] as const;
const USERS = ["C##LDB_NONE", "C##LDB_VIEW", "C##LDB_LIST"] as const;
/** The local administrator of each created pluggable database, who exists in no other container. */
const LOCAL_USER = "LDB_LOCAL";
/** How long the listener may take to answer for a service just started, asked every half second. */
const REGISTERED_WITHIN_MS = 60_000;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} to a disposable Oracle's port and password.`);
  return value;
}

const port = Number(required("ORACLE_TEST_PORT"));
const password = required("ORACLE_TEST_PASSWORD");
/** The password of every user this run creates: a letter first, and within Oracle's 30 bytes. */
const made = `Aa1_${randomBytes(12).toString("hex")}`;

const failures: string[] = [];
const check = (label: string, actual: unknown, expected: unknown): void => {
  const [got, wanted] = [JSON.stringify(actual), JSON.stringify(expected)];
  console.log(`${got === wanted ? "PASS" : "FAIL"} ${label}: ${got}${got === wanted ? "" : `, expected ${wanted}`}`);
  if (got !== wanted) failures.push(label);
};

/** What `use` answers on a session opened as `user`, or the message of what the open or `use` failed with. */
async function answered<T>(
  user: string,
  named: OpenContext["connection"],
  use: (session: OracleSession) => Promise<T>,
  serverLevel?: true,
): Promise<T | string> {
  const connection = { host: HOST, port, user, password: user === "system" ? password : made, ...named };
  const pool = { min: 1, max: 1, idleTimeout: 30_000, acquireTimeout: 60_000 };
  const session = new OracleSession(
    openContext(connection, { pool, ...(serverLevel === undefined ? {} : { serverLevel }) }),
    ORACLE_TEST_GRAMMAR,
  );
  try {
    await session.connect();
    return await use(session);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    await session.disconnect();
  }
}

/** The names the server session lists to `user`. */
const listedTo = (user: string) =>
  answered(user, {}, async (session) => (await session.listContainers()).map(({ name }) => name), true);

/** The container a statement of `session` runs in. */
const containerOf = async (session: OracleSession) =>
  (await session.query("SELECT SYS_CONTEXT('USERENV','CON_NAME') AS NAME FROM DUAL")).rows[0]?.NAME;

const attributes = { user: "sys", password, connectString: `${HOST}:${port}`, privilege: oracledb.SYSDBA };
const admin = await oracledb.getConnection(attributes);
const run = async (sql: string) =>
  ((await admin.execute(sql, [], { outFormat: oracledb.OUT_FORMAT_OBJECT })).rows ?? []) as Record<string, unknown>[];
/** What this run created, dropped in the end, the last one first. */
const drops: string[] = [];

async function checks(): Promise<void> {
  const [server] = await run(
    `SELECT BANNER_FULL AS BANNER, SYS_CONTEXT('USERENV','CON_NAME') AS CONTAINER,
            SYS_CONTEXT('USERENV','SERVICE_NAME') AS SERVICE, SYS_CONTEXT('USERENV','DB_DOMAIN') AS DOMAIN
     FROM V$VERSION`,
  );
  console.log(`=== ${String(server?.BANNER).replace(/\s+/g, " ")}, domain ${server?.DOMAIN ?? "none"} ===`);
  if (server?.CONTAINER !== "CDB$ROOT") throw new Error("The listener's default service opens no root here.");
  const named = (database: string) => (server.DOMAIN ? `${database}.${server.DOMAIN}` : database);

  const taken = await run(
    `SELECT NAME FROM V$PDBS WHERE NAME LIKE 'LDB\\_%' ESCAPE '\\'
     UNION ALL SELECT USERNAME FROM DBA_USERS WHERE USERNAME LIKE 'C##LDB\\_%' ESCAPE '\\'`,
  );
  if (taken.length > 0) throw new Error(`This server already has ${taken.map(({ NAME }) => NAME).join(", ")}.`);

  for (const database of DATABASES) {
    await run(
      `CREATE PLUGGABLE DATABASE ${database} ADMIN USER ${LOCAL_USER} IDENTIFIED BY "${made}"
       FILE_NAME_CONVERT = ('/pdbseed/', '/${database.toLowerCase()}/')`,
    );
    drops.push(`DROP PLUGGABLE DATABASE ${database} INCLUDING DATAFILES`);
  }
  await run("ALTER PLUGGABLE DATABASE LDB_OPEN OPEN");
  drops.push("ALTER PLUGGABLE DATABASE LDB_OPEN CLOSE IMMEDIATE");
  for (const user of USERS) {
    await run(`CREATE USER ${user} IDENTIFIED BY "${made}" CONTAINER = ALL`);
    drops.push(`DROP USER ${user} CASCADE`);
    await run(`GRANT CREATE SESSION TO ${user} CONTAINER = ALL`);
  }
  await run("GRANT SELECT ON SYS.V_$PDBS TO C##LDB_VIEW");
  await run("GRANT SELECT ON SYS.V_$PDBS TO C##LDB_LIST");
  await run("ALTER USER C##LDB_LIST SET CONTAINER_DATA = ALL FOR SYS.V_$PDBS CONTAINER = CURRENT");

  const expected = [server.SERVICE, named("FREEPDB1"), named("LDB_OPEN")];
  for (const user of ["system", "C##LDB_LIST"]) {
    const names = await listedTo(user);
    check(`${user} lists the root and every open pluggable database`, names, expected);
    if (typeof names === "string") continue;
    const opened: unknown[] = [];
    for (const database of names) opened.push(await answered(user, { database }, containerOf));
    check(`${user} opens each by the name listed`, opened, ["CDB$ROOT", "FREEPDB1", "LDB_OPEN"]);
  }

  const refusal =
    "This Oracle user may not list the pluggable databases of the server. In the root, as SYS, grant it SELECT ON SYS.V_$PDBS and set its CONTAINER_DATA = ALL FOR SYS.V_$PDBS CONTAINER = CURRENT, or write the service name of one database in Database Name";
  for (const user of ["C##LDB_NONE", "C##LDB_VIEW"])
    check(`${user} is refused the list`, await listedTo(user), refusal);

  check(
    "a statement with no container chosen is refused",
    await answered("system", {}, containerOf),
    "This Oracle connection names no database; choose a container to run this in, or write its service name in Database Name",
  );
  const localUser = await answered(LOCAL_USER, {}, containerOf);
  check(
    "a user of one pluggable database is told where to sign in",
    [localUser?.toString().includes("ORA-01017"), localUser?.toString().split("\n").at(-1)],
    [
      true,
      "The connection names no database: a user of one pluggable database signs in only with that database's service name in Database Name",
    ],
  );

  const freepdb1 = named("FREEPDB1");
  for (const connection of [{ serviceName: freepdb1 }, { database: freepdb1 }]) {
    const read = await answered("system", connection, async (session) => [
      await containerOf(session),
      (await session.listContainers()).filter(({ isSessionDefault }) => isSessionDefault).map(({ name }) => name),
    ]);
    check(`${Object.keys(connection)[0]} alone opens it and lists its schemas`, read, ["FREEPDB1", ["SYSTEM"]]);
  }

  if (server.DOMAIN) {
    console.log("SKIP a service ORCL in a pluggable database: the listener writes the domain after its name");
    return;
  }
  await run("ALTER SESSION SET CONTAINER = LDB_OPEN");
  await run("BEGIN DBMS_SERVICE.CREATE_SERVICE('ORCL', 'ORCL'); DBMS_SERVICE.START_SERVICE('ORCL'); END;");
  await run("ALTER SESSION SET CONTAINER = CDB$ROOT");
  await run("ALTER SYSTEM REGISTER");
  const deadline = Date.now() + REGISTERED_WITHIN_MS;
  while ((await answered("system", { database: "ORCL" }, containerOf)) !== "LDB_OPEN") {
    if (Date.now() > deadline) throw new Error("The listener never answered for the service ORCL.");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  check("an ORCL outside the root is listed alone", await listedTo("system"), ["ORCL"]);
  check("and a statement with no container chosen runs in it", await answered("system", {}, containerOf), "LDB_OPEN");
}

try {
  await checks();
} finally {
  await run("ALTER SESSION SET CONTAINER = CDB$ROOT");
  for (const drop of drops.reverse()) {
    try {
      await run(drop);
    } catch (error) {
      // The rest is still dropped, and the run fails.
      console.log(`FAIL ${drop}: ${error instanceof Error ? error.message : String(error)}`);
      failures.push(drop);
    }
  }
  await admin.close();
}

console.log("");
if (failures.length > 0) {
  console.error(`${failures.length} check(s) did not hold.`);
  process.exit(1);
}
console.log("Every check held.");
