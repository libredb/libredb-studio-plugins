/**
 * Opt-in live check for a connection that names no database: does a real server answer the
 * monitoring reads over every database, and does maintenance reach the database it was asked for?
 *
 * WHY THIS EXISTS, AND WHY IT CANNOT BE A UNIT TEST. The suite's stand-in answers what its author
 * wrote. Which rows a server records for a session that selected no database, what a `USE` leaves on
 * a pooled connection, and which table OPTIMIZE then reports on are the server's to say.
 *
 * On each server it creates the databases `crm` and `shop`, each with a table `orders`, and checks:
 *
 *  - with no database named, on a pool of one connection: the overview answers without waiting for
 *    itself, its table count is the sum of what each listed database counts on its own, which is one
 *    table for each of the two, storage has one row for each of them, and a slow statement run with no
 *    database selected is listed. Where `@@performance_schema` is 0, as MariaDB ships it, that list is
 *    empty;
 *  - after `USE crm` on that connection, Optimize on `orders` is refused where no database is named
 *    and reports on `shop.orders` where the caller names `shop`;
 *  - with `shop` named, Optimize sends the bare table and reports on `shop.orders`; after the same
 *    `USE crm` it writes the database in front and still does, whether the caller names `shop` or nothing.
 *
 * It is NOT in `bun run test`: the runner excludes `tests/live/` by name. Point it at DISPOSABLE
 * servers, with an account that may create a database. It refuses to start where `crm` or `shop`
 * exists, and drops both when it ends, also where a check or the closing of a session failed. From the
 * repository root, with a password made up for the run:
 *
 *   docker run --rm -d --name empty-database --memory 2g --cpus=1 -e MYSQL_ROOT_PASSWORD=<password> \
 *     -p 127.0.0.1:33126:3306 mysql:8.4
 *   LIBREDB_LIVE_MYSQL_URLS="mysql://root:<password>@127.0.0.1:33126/?allowPublicKeyRetrieval=true" \
 *     bun run --cwd providers/mysql live:empty-database
 *   docker rm -fv empty-database
 *
 * The first start of the image takes some seconds, and until then the script fails to connect.
 * `allowPublicKeyRetrieval` is for the script's own connection, which no TLS protects: MySQL's default
 * sign-in needs the server's key once, and then remembers the account, so the sessions need neither.
 *
 * Run it against a MySQL and a MariaDB. It prints each check on its own line and exits non-zero when any fails.
 */
import mysql from "mysql2/promise";
import { MYSQL_DEFAULT_POOL } from "../../src/connection";
import { MysqlSession } from "../../src/session";
import { openContext } from "../helpers/open-context";

const DATABASES = ["crm", "shop"] as const;
/** The column alias the slow statement's digest text keeps. */
const SLOW_ALIAS = "libredb_live_no_database";
/** How long an answer may take before it is taken to wait for the connection it holds itself. */
const ANSWER_WITHIN_MS = 10_000;

function urls(): URL[] {
  const raw = process.env.LIBREDB_LIVE_MYSQL_URLS;
  if (!raw) {
    throw new Error("Set LIBREDB_LIVE_MYSQL_URLS to a comma-separated list of disposable MySQL-wire URLs.");
  }
  // Every entry is read before the first is dialled, and a bad one is named by its place alone: the
  // parser's own error carries the whole text, password included, and a comma in a password splits one entry in two.
  return raw.split(",").map((entry, index) => {
    const url = URL.canParse(entry.trim()) ? new URL(entry.trim()) : undefined;
    if (url?.protocol !== "mysql:" || url.hostname === "") {
      throw new Error(
        `Entry ${index + 1} of LIBREDB_LIVE_MYSQL_URLS is no mysql:// URL. ` +
          "Percent-encode a slash or a comma in its password, as %2F or %2C.",
      );
    }
    return url;
  });
}

/** A session on a pool of one connection, so a `USE` is seen by whatever runs after it. */
function sessionOn(url: URL, database?: string): MysqlSession {
  const connection = {
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database,
  };
  return new MysqlSession(openContext(connection, { pool: { ...MYSQL_DEFAULT_POOL, min: 1, max: 1 } }));
}

async function within<T>(answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ANSWER_WITHIN_MS} ms`)), ANSWER_WITHIN_MS);
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One Optimize on `orders`: the statement sent and the tables the server's own report names, or the refusal's message.
 * The result a session answers leaves both out of a success, so they are read off the pool's connection.
 */
async function optimizeOrders(session: MysqlSession, container?: string): Promise<string> {
  const { pool } = session as unknown as { pool: mysql.Pool };
  const getConnection = pool.getConnection;
  const sent: string[] = [];
  const reported = new Set<string>();
  pool.getConnection = async () => {
    const connection = await getConnection.call(pool);
    const query = connection.query.bind(connection) as (sql: string) => Promise<[unknown, mysql.FieldPacket[]]>;
    connection.query = (async (sql: string) => {
      const answer = await query(sql);
      if (sql.startsWith("OPTIMIZE")) {
        sent.push(sql);
        for (const row of answer[0] as { Table: string }[]) reported.add(row.Table);
      }
      return answer;
    }) as typeof connection.query;
    return connection;
  };
  try {
    const result = await within(session.runMaintenance("optimize", "orders", container));
    return result.success ? `${sent.join("; ")} on ${[...reported].join(", ")}` : result.message;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    pool.getConnection = getConnection;
  }
}

async function checkServer(url: URL): Promise<string[]> {
  const failures: string[] = [];
  const check = (label: string, actual: unknown, expected: unknown): void => {
    const [got, wanted] = [JSON.stringify(actual), JSON.stringify(expected)];
    console.log(`${got === wanted ? "PASS" : "FAIL"} ${label}: ${got}${got === wanted ? "" : `, expected ${wanted}`}`);
    if (got !== wanted) failures.push(`${url.host}: ${label}`);
  };

  const close = async (label: string, run: () => Promise<unknown>): Promise<void> => {
    try {
      await within(run());
    } catch (error) {
      console.log(`FAIL ${label}: ${error instanceof Error ? error.message : String(error)}`);
      failures.push(`${url.host}: ${label}`);
    }
  };

  const admin = await mysql.createConnection(url.toString());
  const created: string[] = [];
  const sessions: MysqlSession[] = [];
  const opened = async (database?: string): Promise<MysqlSession> => {
    const session = sessionOn(url, database);
    // Before its connect, so one that passes the limit is closed as well.
    sessions.push(session);
    await within(session.connect());
    return session;
  };
  try {
    const [[server]] = await admin.query<mysql.RowDataPacket[]>(
      "SELECT VERSION() AS version, @@performance_schema AS recorded",
    );
    console.log(`\n=== ${server.version} (${url.host}), performance_schema ${server.recorded} ===`);
    for (const name of DATABASES) {
      // Without IF NOT EXISTS: a database of that name is somebody's, and the check stops here.
      await admin.query(`CREATE DATABASE ${name}`);
      created.push(name);
      await admin.query(`CREATE TABLE ${name}.orders (id INT PRIMARY KEY, note VARCHAR(20))`);
      await admin.query(`INSERT INTO ${name}.orders VALUES (1, '${name}')`);
    }

    const unnamed = await opened();
    const overview = await within(unnamed.getOverview());
    const listed = (await within(unnamed.listContainers())).map(({ name }) => name);
    const counts = new Map<string, number>();
    for (const name of listed) counts.set(name, (await within((await opened(name)).getOverview())).tableCount);
    check(
      "the two databases are listed",
      DATABASES.filter((name) => listed.includes(name)),
      DATABASES,
    );
    check(
      "each of the two counts its one table",
      DATABASES.map((name) => counts.get(name)),
      [1, 1],
    );
    check(
      `the overview counts the tables of ${listed.join(", ")}`,
      overview.tableCount,
      [...counts.values()].reduce((sum, count) => sum + count, 0),
    );

    const stored = (await within(unnamed.getStorageStats())).map(({ name }) => name);
    check(
      "storage has one row for each",
      stored.filter((name) => DATABASES.some((database) => name === `Data (${database})`)),
      DATABASES.map((database) => `Data (${database})`),
    );

    await within(unnamed.query(`SELECT SLEEP(0.5) AS ${SLOW_ALIAS}`));
    const slow = await within(unnamed.getSlowQueries({ limit: 50 }));
    if (Number(server.recorded) === 1) {
      check(
        "a slow statement run with no database selected is listed",
        slow.filter(({ query }) => query.includes(SLOW_ALIAS)).length,
        1,
      );
    } else {
      check("a server that records no statements lists none", slow, []);
    }

    await within(unnamed.query("USE crm"));
    check(
      "none named, after USE crm, Optimize with no container",
      await optimizeOrders(unnamed),
      "This MySQL connection names no database. Name one in the connection to run this.",
    );
    check(
      "none named, after USE crm, Optimize with container shop",
      await optimizeOrders(unnamed, "shop"),
      "OPTIMIZE TABLE `shop`.`orders` on shop.orders",
    );

    const named = await opened("shop");
    check(
      "shop named, before a USE, Optimize with no container",
      await optimizeOrders(named),
      "OPTIMIZE TABLE `orders` on shop.orders",
    );
    await within(named.query("USE crm"));
    check(
      "shop named, after USE crm, Optimize with container shop",
      await optimizeOrders(named, "shop"),
      "OPTIMIZE TABLE `shop`.`orders` on shop.orders",
    );
    check(
      "shop named, after USE crm, Optimize with no container",
      await optimizeOrders(named),
      "OPTIMIZE TABLE `shop`.`orders` on shop.orders",
    );
  } finally {
    // Each step runs whatever became of the one before it: a database left behind stops the next run.
    for (const session of sessions) await close("closing a session", () => session.disconnect());
    for (const name of created) await close(`dropping ${name}`, () => admin.query(`DROP DATABASE ${name}`));
    await close("closing the script's own connection", () => admin.end());
  }
  return failures;
}

const failures: string[] = [];
for (const url of urls()) failures.push(...(await checkServer(url)));
if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:\n${failures.join("\n")}`);
  process.exit(1);
}
console.log("\nEvery check passed.");
