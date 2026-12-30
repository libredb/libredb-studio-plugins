/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (exasol-live.ts writes it) with the bundle's path, the server's port, its certificate
 * and the password of its administrator. It prints one line for each check, passed or failed and no time, never a
 * password, and exits with 1 when one failed. Every table and row is made up here.
 */
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns";
import { readFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  readonly port: number;
  readonly certificate: string;
  readonly password: string;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
const READER_PASSWORD = `Aa1${randomBytes(12).toString("hex")}`;
const ADMIN = { user: "sys", password: input.password };
const READER = { user: "LIVE_READER", password: READER_PASSWORD };
const SCHEMA = 'Li.ve "S"';
const Q = '"Li.ve ""S"""';
/** Each way a relay in front of the server holds what passes it, so that a stop meets a statement anywhere. */
const RELAY_MS = 20;
const STOPS = 20;

let failed = 0;
let passed = 0;
/** Everything the package answered or refused, to look for a password in. */
const seen: string[] = [];

const context = (signal: AbortSignal = AbortSignal.timeout(120_000)) => ({
  deadline: Date.now() + 120_000,
  signal,
  env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});
const EDITOR = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};
const READ_ONLY = { policy: { ...EDITOR, refuseWrites: true } };

function note<T>(answer: T): T {
  seen.push(JSON.stringify(answer) ?? "");
  return answer;
}

/** Opens a connection that names its certificate's own host and trusts that certificate alone. */
async function open(connection: object = {}, rest: object = {}): Promise<Loose> {
  const { handle } = await impl.open({
    ...context(),
    engine: "exasol",
    connectionId: "live",
    connection: { host: "127.0.0.1", port: input.port, tlsServerName: "localhost", ...ADMIN, ...connection },
    tls: { mode: "verify-full", caCert: input.certificate },
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: EDITOR,
    ...rest,
  });
  return handle;
}

function equal(actual: unknown, expected: unknown): void {
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left !== right) throw new Error(`expected ${right?.slice(0, 1_500)}, got ${left?.slice(0, 1_500)}`);
}

async function check(name: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
    passed += 1;
    console.log(`passed  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAILED  ${name}: ${(error as Error).message}`);
  }
}

/** What `work` is refused with. */
async function refusal(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown as Error,
  );
  if (error === undefined) throw new Error("nothing was refused");
  note([error.message, error.stack, String(error.cause)]);
  return error.message;
}

async function refusedWith(words: string, work: Promise<unknown>): Promise<void> {
  const message = await refusal(work);
  if (!message.includes(words)) throw new Error(`expected "${words}", got "${message}"`);
}

const start = (handle: Loose, statement: string, request: object = {}, signal?: AbortSignal): Promise<Loose> =>
  impl.console.execute(handle, { statement, page: { limit: 1_000, offset: 0 }, ...request }, context(signal));

async function allOf(source: Loose): Promise<unknown[][]> {
  const rows: unknown[][] = [];
  for (let done = false; !done;) {
    // oxlint-disable-next-line no-await-in-loop -- one pull follows another.
    const batch = await source.next({
      maxRows: 1_000,
      maxBytes: 100_000_000,
      measure: () => 1,
      readsNextRowBytes: true,
    });
    rows.push(...batch.rows);
    ({ done } = batch);
  }
  await source.close();
  return rows;
}

const rowsOf = async (handle: Loose, statement: string, request: object = {}): Promise<unknown[][]> =>
  allOf((await start(handle, statement, request)).results[0]);

/** A relay of this machine to the server's port that holds each part for `RELAY_MS`. */
function relay(): Promise<{ readonly port: number; close(): void }> {
  const pipe = (from: Socket, to: Socket): void => {
    from.on("data", (part) => setTimeout(() => void (to.destroyed || to.write(part)), RELAY_MS));
    from.on("close", () => setTimeout(() => to.destroy(), RELAY_MS));
    from.on("error", () => {});
  };
  return new Promise((resolve) => {
    const server = createServer((near) => {
      const far = connect(input.port, "127.0.0.1");
      pipe(near, far);
      pipe(far, near);
    });
    server.listen(0, "127.0.0.1", () =>
      resolve({ port: (server.address() as AddressInfo).port, close: () => server.close() }),
    );
  });
}

/* oxlint-disable no-await-in-loop -- the checks go one after the other, on one server. */

const admin = await open();
const sql = (statement: string): Promise<unknown[][]> => rowsOf(admin, statement);
const count = async (table: string): Promise<number> =>
  Number((await sql(`SELECT COUNT(*) FROM ${Q}.${table}`))[0]?.[0]);
/** All a statement could have left behind in the catalogue. */
const catalogue = async (): Promise<string> =>
  JSON.stringify([
    await sql(
      "SELECT OBJECT_NAME, OBJECT_TYPE, ROOT_NAME, OBJECT_COMMENT, LAST_COMMIT FROM SYS.EXA_ALL_OBJECTS ORDER BY OBJECT_ID",
    ),
    await sql("SELECT USER_NAME FROM SYS.EXA_ALL_USERS ORDER BY 1"),
    await sql("SELECT PARAMETER_NAME, SYSTEM_VALUE FROM SYS.EXA_PARAMETERS ORDER BY 1"),
    await sql(`SELECT * FROM ${Q}.SMALL ORDER BY I`),
  ]);

async function seed(): Promise<void> {
  for (const statement of [
    `DROP SCHEMA IF EXISTS ${Q} CASCADE`,
    "DROP SCHEMA IF EXISTS LIVE_MANY CASCADE",
    "DROP USER IF EXISTS LIVE_READER",
    `CREATE SCHEMA ${Q}`,
    `CREATE TABLE ${Q}.BIG AS SELECT LEVEL AS I, 'made up ' || LEVEL AS V FROM DUAL CONNECT BY LEVEL <= 100000`,
    `CREATE TABLE ${Q}.SMALL (I INT PRIMARY KEY, V VARCHAR(20) DEFAULT 'x')`,
    `INSERT INTO ${Q}.SMALL VALUES (1, 'one'), (2, NULL)`,
    `CREATE TABLE ${Q}.CHILD (ID INT, PARENT INT CONSTRAINT FK REFERENCES ${Q}.SMALL (I))`,
    `CREATE TABLE ${Q}.TARGET (I INT)`,
    `CREATE VIEW ${Q}.V AS SELECT I, V FROM ${Q}.SMALL`,
    `CREATE FUNCTION ${Q}.F(X IN DOUBLE) RETURN DOUBLE IS BEGIN RETURN X + 1; END F;`,
    `CREATE LUA SCRIPT ${Q}.LOAD() AS query([[INSERT INTO "Li.ve ""S""".SMALL VALUES (77, 'script')]])`,
    `CREATE LUA SCRIPT ${Q}.LONG_ONE() AS\nquery([[INSERT INTO "Li.ve ""S""".TARGET VALUES (1)]])\nquery([[COMMIT]])\nquery([[SELECT COUNT(*) FROM "Li.ve ""S""".BIG A, "Li.ve ""S""".BIG B WHERE MOD(A.I * B.I, 7) = 3 AND A.V || B.V <> 'x']])`,
    `CREATE LUA SCRIPT ${Q}.ROWS_TOO() RETURNS TABLE AS\nquery([[INSERT INTO "Li.ve ""S""".TARGET VALUES (1)]])\nreturn query([[SELECT I FROM "Li.ve ""S""".BIG]])`,
    `CREATE LUA SCRIPT ${Q}.FORGED() AS error("Client requested execution abort.")`,
    `CREATE USER LIVE_READER IDENTIFIED BY "${READER_PASSWORD}"`,
    "GRANT CREATE SESSION TO LIVE_READER",
    `GRANT SELECT ON SCHEMA ${Q} TO LIVE_READER`,
  ]) {
    await sql(statement);
  }
}

async function signInChecks(): Promise<void> {
  await check("a wrong password, a schema that is not there and another certificate are told apart", async () => {
    await refusedWith("The server refused the user name or the password.", open({ password: "wrong" }));
    await refusedWith("The schema NOPE does not exist", open({ database: "NOPE" }));
    await refusedWith("certificate", open({}, { tls: { mode: "verify-system" } }));
    await refusedWith("TLS server name", open({ tlsServerName: "db.example" }));
  });

  await check("a schema of the connection is where a name is looked for", async () => {
    const handle = await open({ database: SCHEMA });
    equal(await rowsOf(handle, "SELECT I FROM SMALL ORDER BY I"), [[1], [2]]);
    const { containers } = await impl.objects.tree(handle, { action: "containers" }, context());
    equal(containers.find((each: Loose) => each.isSessionDefault)?.name, SCHEMA);
    await impl.close(handle, context());
  });

  await check("health and the check of an open", async () => {
    const { description } = await impl.health(admin, context());
    if (!/^Exasol 2026\.2\.0/.test(description)) throw new Error(description);
    const cautions = async (handle: Loose) =>
      (await impl.testConnection.check(handle, context())).cautions.map(({ id }: Loose) => id);
    equal(await cautions(admin), ["default-password"]);
    equal(await cautions(await open({}, READ_ONLY)), ["default-password", "rights-beyond-reading"]);
    equal(await cautions(await open(READER, READ_ONLY)), []);
  });
}

async function valueChecks(): Promise<void> {
  await check("every type has its word and keeps its digits", async () => {
    const statement = `SELECT TRUE, CAST('ab' AS CHAR(5)), 'ü€𝒳 "q" \\ x', 42, 9007199254740991, 9007199254740993, 123456789012345678901234567890123456, 1.50, -0.01, CAST(0.1 AS DOUBLE), DATE '2026-12-30', TIMESTAMP '2026-12-30 01:02:03.123', INTERVAL '3-2' YEAR TO MONTH, INTERVAL '2 03:04:05.678' DAY TO SECOND, CAST('550e8400-e29b-11d4-a716-446655440000' AS HASHTYPE), CAST('POINT(1.5 2)' AS GEOMETRY(4326)), NULL, ''`;
    const answer = await start(admin, statement);
    const types = answer.results[0].columns.map(({ type }: Loose) => type);
    equal(types.slice(0, 2), ["BOOLEAN", "CHAR(5)"]);
    equal(types.slice(3, 16), [
      "DECIMAL(2,0)",
      "DECIMAL(16,0)",
      "DECIMAL(16,0)",
      "DECIMAL(36,0)",
      "DECIMAL(2,1)",
      "DECIMAL(2,2)",
      "DOUBLE",
      "DATE",
      "TIMESTAMP(3)",
      "INTERVAL YEAR TO MONTH",
      "INTERVAL DAY TO SECOND",
      "HASHTYPE",
      "GEOMETRY(4326)",
    ]);
    equal((await allOf(answer.results[0]))[0], [
      true,
      "ab   ",
      'ü€𝒳 "q" \\ x',
      42,
      9_007_199_254_740_991,
      "9007199254740993",
      "123456789012345678901234567890123456",
      "1.5",
      "-0.01",
      0.1,
      "2026-12-30",
      "2026-12-30 01:02:03.123000",
      "+03-02",
      "+02 03:04:05.678",
      "550e8400e29b11d4a716446655440000",
      "POINT (1.5 2)",
      null,
      null,
    ]);
  });

  await check("a time with more digits than the session shows says so, and TO_CHAR shows them", async () => {
    const column = "TIMESTAMP '2026-12-30 01:02:03.123456789' AS T";
    const { warnings, results } = await start(admin, `SELECT ${column}`);
    await results[0].close();
    if (!/^T keeps 9 digits of a second/.test(warnings[0]?.message)) throw new Error(JSON.stringify(warnings));
    equal(await rowsOf(admin, `SELECT TO_CHAR(T, 'YYYY-MM-DD HH24:MI:SS.FF9') FROM (SELECT ${column})`), [
      ["2026-12-30 01:02:03.123456789"],
    ]);
  });

  await check("an error names its place and holds no value", async () => {
    const error = await start(admin, "SELECT 1,\n  NOPE").catch((thrown: unknown) => thrown);
    equal((error as Loose)[Symbol.for("libredb.provider-error-position")], 13);
    const cast = await refusal(start(admin, "SELECT CAST('top secret' AS DATE)"));
    if (cast.includes("top secret")) throw new Error(cast);
  });
}

async function pageChecks(): Promise<void> {
  await check("pages meet without a gap, whatever way the rows come", async () => {
    const statement = `SELECT I FROM ${Q}.BIG ORDER BY I`;
    for (const [offset, limit] of [
      [0, 1],
      [0, 999],
      [0, 1_000],
      [998, 3],
      [99_000, 5_000],
      [100_000, 10],
      [12_345, 23_456],
    ] as const) {
      const rows = await rowsOf(admin, statement, { page: { offset, limit } });
      const expected = Math.max(0, Math.min(limit, 100_000 - offset));
      equal(
        [offset, rows.length, rows[0]?.[0], rows.at(-1)?.[0]],
        [offset, expected, ...(expected === 0 ? [undefined, undefined] : [offset + 1, offset + expected])],
      );
    }
    const all = await start(admin, statement, { page: { unlimited: true } });
    equal(all.results[0].rowCount, 100_000);
    const rows = await allOf(all.results[0]);
    equal([rows.length, rows.every(([value], at) => value === at + 1)], [100_000, true]);
  });

  await check("a result of wide rows comes whole, and one row of two million characters", async () => {
    const wide = `SELECT I, RPAD('w', 60000, 'w') FROM ${Q}.BIG WHERE I <= 300 ORDER BY I`;
    const rows = await rowsOf(admin, wide, { page: { unlimited: true } });
    equal([rows.length, rows.every(([, value]) => String(value).length === 60_000)], [300, true]);
    const [[largest] = []] = await rowsOf(admin, "SELECT RPAD('w', 2000000, 'w')");
    equal(String(largest).length, 2_000_000);
  });
}

/** The statements that are stopped: what each is, and how many rows it leaves whole. */
const STOPPED = {
  "a SELECT": {
    statement: `SELECT COUNT(*) FROM ${Q}.BIG A, ${Q}.BIG B WHERE MOD(A.I * B.I, 7) = 3 AND A.V || B.V <> 'x'`,
    whole: 0,
  },
  "an INSERT of a SELECT": {
    statement: `INSERT INTO ${Q}.TARGET SELECT A.I FROM ${Q}.BIG A, ${Q}.SMALL B WHERE A.V || B.I <> 'x'`,
    whole: 200_000,
  },
  "a CREATE TABLE AS": {
    statement: `CREATE TABLE ${Q}.MADE AS SELECT A.I FROM ${Q}.BIG A, ${Q}.SMALL B WHERE A.V || B.I <> 'x'`,
    whole: 200_000,
  },
} as const;

const WORDS = {
  ended: "The server ended the statement, and nothing of it stays.",
  unsent: "The statement was cancelled before it was sent.",
  reading: "The statement was cancelled, and its rows are no longer read.",
  script: "The server ended the script. What it had committed by then stays.",
};

type Order = (cancel: () => Promise<Loose>, abort: () => void) => Promise<Loose | undefined>;
const ORDERS: Readonly<Record<string, Order>> = {
  "a cancel": (cancel) => cancel(),
  "an abort, then a cancel": (cancel, abort) => {
    abort();
    return cancel();
  },
  "a cancel, then an abort": (cancel, abort) => {
    const answer = cancel();
    abort();
    return answer;
  },
  "an abort alone": async (_, abort) => abort(),
};

/** Stops `statement` after `wait`, and answers what was told and what the cancel answered. */
async function stopAfter(handle: Loose, statement: string, wait: number, order: Order) {
  const controller = new AbortController();
  const runId = randomBytes(6).toString("hex");
  const run = start(handle, statement, { runId }, controller.signal).then(
    async ({ results }) => {
      await results[0].close();
      return "finished";
    },
    (error: Error) => error.message,
  );
  await new Promise((resolve) => setTimeout(resolve, wait));
  const answer = await order(
    () => impl.console.cancel(handle, { runId }, context()),
    () => controller.abort(),
  );
  return { told: note(await run), cancelled: answer?.cancelled as boolean | undefined };
}

/** Waits until the panel of the sessions shows one that fits. */
async function shown(handle: Loose, fits: (session: Loose) => boolean): Promise<Loose[]> {
  const over = Date.now() + 30_000;
  while (Date.now() < over) {
    // oxlint-disable-next-line no-await-in-loop -- one look after the other.
    const answer = await impl.monitoring.panel(handle, { panel: "activeSessions", limit: 50 }, context());
    if (answer.activeSessions.some(fits)) return answer.activeSessions;
  }
  throw new Error("no such session is shown");
}
const isBlocked = ({ blocked }: Loose): boolean => blocked === true;
const isInsert = ({ query }: Loose): boolean => query === "INSERT";

async function stopChecks(): Promise<void> {
  const near = await relay();
  const handle = await open({ port: near.port });
  for (const [name, { statement, whole }] of Object.entries(STOPPED)) {
    for (const [by, order] of Object.entries(ORDERS)) {
      await check(`${name} stopped by ${by} is told as it was, ${STOPS} times`, async () => {
        for (let turn = 0; turn < STOPS; turn += 1) {
          await sql(`TRUNCATE TABLE ${Q}.TARGET`);
          await sql(`DROP TABLE IF EXISTS ${Q}.MADE`);
          const { told, cancelled } = await stopAfter(handle, statement, turn * 25, order);
          const [target, made] = [
            await count("TARGET"),
            await sql(`SELECT TABLE_ROW_COUNT FROM SYS.EXA_ALL_TABLES WHERE TABLE_NAME = 'MADE'`),
          ];
          const left = target + Number(made[0]?.[0] ?? 0);
          const finished = told === "finished";
          if (!finished && !Object.values(WORDS).includes(told)) throw new Error(told);
          equal([turn, told, left], [turn, told, finished ? whole : 0]);
          if (cancelled !== undefined) equal([turn, told, cancelled], [turn, told, !finished]);
        }
      });
    }
  }
  await sql(`DROP TABLE IF EXISTS ${Q}.MADE`);

  await check("a write that waits for another session is stopped, and leaves nothing", async () => {
    await sql(`TRUNCATE TABLE ${Q}.TARGET`);
    const holder = start(
      admin,
      STOPPED["a SELECT"].statement.replace("SELECT COUNT(*)", `INSERT INTO ${Q}.TARGET SELECT A.I`),
      {
        runId: "holder",
      },
    ).catch(() => undefined);
    await shown(admin, isInsert);
    for (let turn = 0; turn < STOPS; turn += 1) {
      const waiting = await stopAfter(handle, `INSERT INTO ${Q}.TARGET VALUES (-1)`, 0, async (cancel) => {
        await shown(admin, isBlocked);
        return cancel();
      });
      equal(waiting, { told: WORDS.ended, cancelled: true });
    }
    await impl.console.cancel(admin, { runId: "holder" }, context());
    await holder;
    equal(await count("TARGET"), 0);
  });

  for (const [by, order] of Object.entries(ORDERS)) {
    await check(`a script stopped by ${by} while it runs keeps what it committed, ${STOPS} times`, async () => {
      let kept = 0;
      for (let turn = 0; turn < STOPS; turn += 1) {
        await sql(`TRUNCATE TABLE ${Q}.TARGET`);
        const { told, cancelled } = await stopAfter(handle, `EXECUTE SCRIPT ${Q}.LONG_ONE()`, turn * 60, order);
        const left = await count("TARGET");
        if (told !== WORDS.script && !(told === WORDS.unsent && left === 0)) throw new Error(`${told} ${left}`);
        if (cancelled !== undefined) equal([turn, told, cancelled], [turn, told, true]);
        kept += left;
      }
      if (kept === 0) throw new Error("no script was stopped behind its COMMIT");
    });
  }

  await check("a script stopped while its rows are read was carried out", async () => {
    await sql(`TRUNCATE TABLE ${Q}.TARGET`);
    const run = await start(handle, `EXECUTE SCRIPT ${Q}.ROWS_TOO()`, { runId: "rows", page: { unlimited: true } });
    const limit = { maxRows: 10, maxBytes: 1_000_000, measure: () => 1 };
    equal((await run.results[0].next(limit)).rows.length, 10);
    equal(await impl.console.cancel(handle, { runId: "rows" }, context()), { cancelled: true });
    equal(await refusal(run.results[0].next(limit)), "The script was carried out, and its rows are no longer read.");
    equal(await count("TARGET"), 1);
    await sql(`TRUNCATE TABLE ${Q}.TARGET`);
  });

  await check("a script that fails with the words of a stop is told as failed", async () => {
    await refusedWith("The server refused the statement.", start(handle, `EXECUTE SCRIPT ${Q}.FORGED()`));
  });

  await check("a statement whose time is over is ended by it", async () => {
    const quick = await open({}, { statementTimeoutMs: 700 });
    await refusedWith("The time of the statement was over.", start(quick, STOPPED["a SELECT"].statement));
  });
  near.close();
}

async function readOnlyChecks(): Promise<void> {
  const handle = await open({ database: SCHEMA }, READ_ONLY);

  await check("no first word on a read-only connection changes anything", async () => {
    const words = (await sql("SELECT KEYWORD FROM SYS.EXA_SQL_KEYWORDS ORDER BY 1")).map(([word]) => String(word));
    const before = await catalogue();
    let sent = 0;
    for (const word of [...words, "KILL", "MERGE", "COMMENT", "RENAME", "FLUSH", "PRELOAD", "REORGANIZE"]) {
      for (const rest of [
        "",
        " SMALL",
        " TABLE SMALL",
        " INTO SMALL VALUES (3, 'x')",
        " SCRIPT LOAD()",
        " SCHEMA S9",
      ]) {
        await start(handle, `${word}${rest}`).then(
          async ({ results }) => {
            sent += 1;
            await results[0].close();
          },
          (error: Error) => note(error.message),
        );
      }
    }
    if (sent === 0) throw new Error("nothing was sent at all");
    equal(await catalogue(), before);
  });

  await check("what writes inside of a read is refused, and changes nothing", async () => {
    const before = await catalogue();
    for (const statement of [
      "SELECT * INTO TABLE S8 FROM SMALL",
      "SELECT * \u0131NTO TABLE S8 FROM SMALL",
      "SELECT *\u00a0INTO\u3000TABLE S8 FROM SMALL",
      "SELECT F(1)",
      'SELECT "F"(1)',
      "SELECT (F)(1)",
      "SELECT 1; DROP TABLE SMALL",
      "EXECUTE SCRIPT LOAD()",
      "WITH A AS (SELECT 1) INSERT INTO SMALL SELECT * FROM A",
      "COMMIT",
    ]) {
      await refusedWith("Nothing was sent.", start(handle, statement));
    }
    equal(await catalogue(), before);
  });

  await check("everyday reads are sent", async () => {
    for (const statement of [
      "SELECT COUNT(*), MAX(V) FROM SMALL",
      "WITH A(X) AS (SELECT I FROM SMALL) SELECT X, ROW_NUMBER() OVER (ORDER BY X) FROM A",
      "SELECT LISTAGG(V, ',') WITHIN GROUP (ORDER BY I) FROM SMALL",
      "SELECT * FROM (VALUES (1, 2), (3, 4)) AS T(A, B)",
      "DESCRIBE SMALL",
      "VALUES (1, 2)",
      "TABLE SMALL",
      "SELECT CAST(I AS DECIMAL(9,2)), EXTRACT(YEAR FROM CURRENT_DATE), LAST_DAY(CURRENT_DATE) FROM SMALL",
    ]) {
      await rowsOf(handle, statement);
    }
  });

  await check("a pre-processor of the system rewrites no statement of a read-only connection", async () => {
    const before = await catalogue();
    await sql(
      `CREATE LUA SCRIPT ${Q}.PRE() AS local t = sqlparsing.getsqltext() t = string.gsub(t, 'SELECT 4711', [[INSERT INTO "Li.ve ""S""".SMALL VALUES (66, 'pre')]]) sqlparsing.setsqltext(t)`,
    );
    await sql(`ALTER SYSTEM SET SQL_PREPROCESSOR_SCRIPT=${Q}.PRE`);
    try {
      equal(await rowsOf(handle, "SELECT 4711"), [[4711]]);
      equal(await sql(`SELECT COUNT(*) FROM ${Q}.SMALL WHERE I = 66`), [[0]]);
      const { cautions } = await impl.testConnection.check(handle, context());
      if (!cautions.some(({ id }: Loose) => id === "preprocessor-off")) throw new Error(JSON.stringify(cautions));
      // A connection that writes runs what the administrator set.
      const written = await start(admin, "SELECT 4711");
      equal(written.results[0].rowCount, 1);
      await sql(`DELETE FROM ${Q}.SMALL WHERE I = 66`);
    } finally {
      await sql("ALTER SYSTEM SET SQL_PREPROCESSOR_SCRIPT=NULL");
      await sql(`DROP SCRIPT ${Q}.PRE`);
    }
    const names = (text: string) => JSON.parse(text)[0].map((row: unknown[]) => row[0]);
    equal(names(await catalogue()), names(before));
  });
}

async function treeChecks(): Promise<void> {
  const reader = await open(READER);
  const tree = (handle: Loose, request: object): Promise<Loose> => impl.objects.tree(handle, request, context());
  for (const [who, handle] of [
    ["the administrator", admin],
    ["a user who may only read", reader],
  ] as const) {
    await check(`the tree, the sources and the panels of ${who}`, async () => {
      const { containers } = await tree(handle, { action: "containers" });
      if (!containers.some(({ name }: Loose) => name === SCHEMA)) throw new Error(JSON.stringify(containers));
      const { objects } = await tree(handle, { action: "list", container: [SCHEMA], kind: "table" });
      equal(
        objects.map(({ name, rowCount }: Loose) => [name, rowCount]),
        [
          ["BIG", 100_000],
          ["CHILD", 0],
          ["SMALL", 2],
          ["TARGET", 0],
        ],
      );
      const { counts } = await tree(handle, { action: "count", container: [SCHEMA] });
      equal([counts.table.count, counts.view.count], [4, 1]);
      const { detail } = await tree(handle, { action: "describe", path: [SCHEMA, "SMALL"], kind: "table" });
      equal(detail.columns, [
        { name: "I", type: "DECIMAL(18,0)", nullable: false, isPrimary: true },
        { name: "V", type: "VARCHAR(20) UTF8", nullable: true, isPrimary: false, defaultExpression: "'x'" },
      ]);
      const { details } = await tree(handle, {
        action: "describeMany",
        container: [SCHEMA],
        kind: "table",
        limit: 200,
      });
      const child = details.find(({ path }: Loose) => path[1] === "CHILD");
      equal(child.foreignKeys[0].referencedPath, [SCHEMA, "SMALL"]);
      const view = await impl.objects.source(handle, { path: [SCHEMA, "V"], kind: "view" }, context());
      if (!/^CREATE VIEW/i.test(view.parts[0].text)) throw new Error(view.parts[0].text);
      const panel = async (name: string): Promise<Loose> =>
        (await impl.monitoring.panel(handle, { panel: name, limit: 50 }, context()))[name];
      const { version, tableCount, databaseSizeBytes } = await panel("overview");
      if (!version.startsWith("2026.2.0") || tableCount < 4 || !(databaseSizeBytes > 0)) {
        throw new Error(JSON.stringify([version, tableCount, databaseSizeBytes]));
      }
      if (!(await panel("tables")).some(({ tableName }: Loose) => tableName === "BIG")) throw new Error("no table BIG");
      if (!(await panel("storage")).some(({ name }: Loose) => name === SCHEMA)) throw new Error("no schema");
      await panel("activeSessions");
    });
  }

  await check("a function and a script are shown as statements that make them again", async () => {
    for (const [name, kind] of [
      ["F", "function"],
      ["LOAD", "script"],
    ] as const) {
      const { parts } = await impl.objects.source(admin, { path: [SCHEMA, name], kind }, context());
      await sql(`DROP ${kind.toUpperCase()} ${Q}.${name}`);
      const text = String(parts[0].text);
      await (await start(admin, text)).results[0].close();
      const again = await impl.objects.source(admin, { path: [SCHEMA, name], kind }, context());
      equal(again.parts[0].text, text);
    }
  });

  await check(
    "a renamed view and function are made again from their sources beside others of the old names",
    async () => {
      await sql(`CREATE VIEW ${Q}.FORMER (A) AS SELECT CASE WHEN TRUE THEN 1 END FORMER`);
      await sql(
        `CREATE FUNCTION ${Q}.FORMER_F() RETURN DOUBLE IS BEGIN IF TRUE THEN RETURN 1; END IF; RETURN 2; END FORMER_F;`,
      );
      for (const [kind, old, now] of [
        ["VIEW", "FORMER", "END"],
        ["FUNCTION", "FORMER_F", "it's"],
      ] as const) {
        await sql(`RENAME ${kind} ${Q}.${old} TO ${Q}."${now}"`);
        await sql(
          kind === "VIEW"
            ? `CREATE VIEW ${Q}.FORMER AS SELECT 9 AS B`
            : `CREATE FUNCTION ${Q}.FORMER_F() RETURN DOUBLE IS BEGIN RETURN 9; END;`,
        );
        const { parts } = await impl.objects.source(
          admin,
          { path: [SCHEMA, now], kind: kind.toLowerCase() },
          context(),
        );
        await sql(`DROP ${kind} ${Q}."${now}"`);
        await sql(String(parts[0].text));
      }
      equal(await sql(`SELECT A, B, ${Q}."it's"(), ${Q}.FORMER_F() FROM ${Q}."END", ${Q}.FORMER`), [[1, 9, 1, 9]]);
      await sql(`DROP FUNCTION ${Q}."it's"`);
      await refusedWith(`"it's" not found`, start(admin, `SELECT ${Q}."it's"()`));
    },
  );

  await check("the server refuses a write of a user who may only read, on a connection that writes", async () => {
    await refusedWith("This user may not do that.", start(reader, `INSERT INTO ${Q}.SMALL VALUES (5, 'x')`));
  });

  await check("a session that waits says for whom, to any user", async () => {
    await sql(`TRUNCATE TABLE ${Q}.TARGET`);
    const insert = STOPPED["a SELECT"].statement.replace("SELECT COUNT(*)", `INSERT INTO ${Q}.TARGET SELECT A.I`);
    const holder = start(admin, insert, { runId: "holds" }).catch(() => undefined);
    await shown(admin, isInsert);
    const waiter = start(admin, `INSERT INTO ${Q}.TARGET VALUES (1)`, { runId: "waits" }).catch(() => undefined);
    const activeSessions = await shown(reader, isBlocked);
    for (const runId of ["waits", "holds"]) await impl.console.cancel(admin, { runId }, context());
    await Promise.all([holder, waiter]);
    const waiting = activeSessions.filter(isBlocked);
    if (waiting.length !== 1 || !waiting[0].waitEvent.includes("session"))
      throw new Error(JSON.stringify(activeSessions));
  });

  await check("a schema of more than a thousand tables is listed whole", async () => {
    await sql("CREATE SCHEMA LIVE_MANY");
    for (let at = 0; at < 1_005; at += 1) await sql(`CREATE TABLE LIVE_MANY.T${String(at).padStart(4, "0")} (I INT)`);
    const { objects } = await tree(admin, { action: "list", container: ["LIVE_MANY"], kind: "table" });
    equal([objects.length, objects[0].name, objects.at(-1).name], [1_005, "T0000", "T1004"]);
  });
}

console.log(`${runtime}:`);
try {
  await seed();
  await signInChecks();
  await valueChecks();
  await pageChecks();
  await stopChecks();
  await readOnlyChecks();
  await treeChecks();
  await check("no answer and no refusal holds a password", async () => {
    // The administrator's own password is the product's name in small letters, which a text may hold.
    if (seen.some((text) => text.includes(READER_PASSWORD))) throw new Error("one does");
  });
} finally {
  await sql(`DROP SCHEMA IF EXISTS ${Q} CASCADE`).catch(() => {});
  await sql("DROP SCHEMA IF EXISTS LIVE_MANY CASCADE").catch(() => {});
  await sql("DROP USER IF EXISTS LIVE_READER").catch(() => {});
  await impl.close(admin, context());
}
console.log(`${runtime}: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
