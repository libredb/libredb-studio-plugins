/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (saphana-live.ts writes it) with the bundle's path, the server's ports and the
 * password of its administrator. It prints one line for each check, never a password, and exits with 1 when one failed.
 */
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  readonly port: number;
  readonly systemPort: number;
  readonly password: string;
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for the passwords in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

const context = (signal = AbortSignal.timeout(90_000)) => ({
  deadline: Date.now() + 90_000,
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

/** The users of the check: one with a schema of its own, and one that has to change its password first. */
const secret = (): string => `Aa1${randomBytes(12).toString("hex")}`;
const LIVE = { user: "LIVE_USER", password: secret() };
const NEW = { user: "LIVE_NEW", password: secret() };
const SCHEMA = 'Live "Schema"';
const QUOTED = '"Live ""Schema"""';

const admin = { host: "127.0.0.1", port: input.port, user: "SYSTEM", password: input.password };
const live = { ...admin, ...LIVE, schema: SCHEMA };

function note<T>(answer: T): T {
  seen.push(JSON.stringify(answer) ?? "");
  return answer;
}

async function open(connection: object = live, rest: object = {}, signal?: AbortSignal): Promise<Loose> {
  const answer = await impl.open({
    ...context(signal),
    engine: "saphana",
    connectionId: "live",
    connection,
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: EDITOR,
    ...rest,
  });
  const { handle, ...told } = answer;
  note(told);
  return { handle, ...told };
}

const close = (handle: Loose) => impl.close(handle, context());

function equal(actual: unknown, expected: unknown): void {
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left !== right) throw new Error(`expected ${right?.slice(0, 1_500)}, got ${left?.slice(0, 1_500)}`);
}

async function check(name: string, work: () => Promise<unknown>): Promise<void> {
  const started = performance.now();
  try {
    const said = await work();
    passed += 1;
    const time = Math.round(performance.now() - started);
    console.log(`ok    ${name} (${time} ms)${typeof said === "string" ? `: ${said}` : ""}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${name}: ${(error as Error).message}`);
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

async function refusedWith(words: string, work: Promise<unknown>): Promise<string> {
  const message = await refusal(work);
  if (!message.includes(words)) throw new Error(`expected "${words}", got "${message}"`);
  return message;
}

const start = (handle: Loose, statement: string, request: object = {}, signal?: AbortSignal) =>
  impl.console.execute(handle, { statement, page: { limit: 1_000, offset: 0 }, ...request }, context(signal));

const pull = (source: Loose, maxRows = 100_000) =>
  source.next({ maxRows, maxBytes: 100_000_000, measure: () => 1, readsNextRowBytes: true });

async function allOf(source: Loose): Promise<unknown[][]> {
  const rows: unknown[][] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one pull follows another.
    const batch = await pull(source);
    for (const row of batch.rows) rows.push(row);
    if (batch.done) break;
  }
  await source.close();
  return note(rows);
}

const rowsOf = async (handle: Loose, statement: string, request: object = {}): Promise<unknown[][]> =>
  allOf((await start(handle, statement, request)).results[0]);

async function until(holds: () => Promise<boolean>, what: string, ms = 20_000): Promise<number> {
  const started = performance.now();
  // oxlint-disable-next-line no-await-in-loop -- each turn looks again.
  while (!(await holds())) {
    if (performance.now() - started > ms) throw new Error(`${what} did not come within ${ms} ms`);
    // oxlint-disable-next-line no-await-in-loop -- the wait between two looks.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return Math.round(performance.now() - started);
}

/** The administrator's connection, which asks the server what is left of the others. */
const { handle: observer } = await open(admin);
const count = async (statement: string): Promise<number> => Number((await rowsOf(observer, statement))[0]?.[0]);
const connectionsOf = (user: string): Promise<number> =>
  count(
    `SELECT COUNT(*) FROM SYS.M_CONNECTIONS WHERE USER_NAME = '${user}' AND CONNECTION_TYPE = 'Remote' AND CONNECTION_STATUS <> ''`,
  );
const statementsOf = (user: string, status: string): Promise<number> =>
  count(
    `SELECT COUNT(*) FROM SYS.M_ACTIVE_STATEMENTS S JOIN SYS.M_CONNECTIONS C ON C.CONNECTION_ID = S.CONNECTION_ID WHERE C.USER_NAME = '${user}' AND S.STATEMENT_STATUS = '${status}'`,
  );
const noneLeft = (what: string): Promise<number> =>
  until(async () => (await connectionsOf(LIVE.user)) === 0, `the end of every connection after ${what}`);

async function quietly(handle: Loose, statement: string): Promise<void> {
  await start(handle, statement).catch(() => {});
}

async function dropAll(): Promise<void> {
  await quietly(observer, `DROP SCHEMA ${QUOTED} CASCADE`);
  for (const { user } of [LIVE, NEW]) {
    // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
    await quietly(observer, `DROP USER ${user} CASCADE`);
  }
}

async function seed(): Promise<void> {
  await dropAll();
  const statements = [
    `CREATE USER ${LIVE.user} PASSWORD "${LIVE.password}" NO FORCE_FIRST_PASSWORD_CHANGE`,
    `CREATE USER ${NEW.user} PASSWORD "${NEW.password}"`,
    `CREATE SCHEMA ${QUOTED} OWNED BY ${LIVE.user}`,
  ];
  // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
  for (const statement of statements) await start(observer, statement);
  const { handle } = await open();
  const own = [
    'CREATE COLUMN TABLE "a/b ""T""" (ID INTEGER PRIMARY KEY, NAME NVARCHAR(20) DEFAULT \'x\' NOT NULL, AMOUNT DECIMAL(10,2), UNIQUE (NAME))',
    'CREATE COLUMN TABLE CHILD (ID INTEGER GENERATED BY DEFAULT AS IDENTITY, PARENT INTEGER, FOREIGN KEY (PARENT) REFERENCES "a/b ""T""" (ID))',
    "CREATE COLUMN TABLE DOCUMENTS (ID INTEGER PRIMARY KEY, WORDS NCLOB, BYTES BLOB, LONG TEXT)",
    "CREATE SEQUENCE NUMBERS",
    'CREATE VIEW NAMES AS SELECT ID, NAME FROM "a/b ""T"""',
    "CREATE SYNONYM OTHER FOR CHILD",
    "CREATE FUNCTION DOUBLED (N INTEGER) RETURNS R INTEGER AS BEGIN R = :N * 2; END",
    "CREATE PROCEDURE CHOOSE (IN N INTEGER, OUT R INTEGER) AS BEGIN IF :N > 1 THEN R = 1; ELSE R = 0; END IF; END",
    "CREATE TRIGGER STAMP BEFORE INSERT ON CHILD REFERENCING NEW ROW NEW FOR EACH ROW BEGIN DECLARE X INTEGER; X = 1; END",
  ];
  // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
  for (const statement of own) await start(handle, statement);
  await close(handle);
}

async function signIns(): Promise<void> {
  await check("opens on the tenant's own port", async () => {
    const { handle, serverVersion, engineUser } = await open();
    equal(await rowsOf(handle, "SELECT CURRENT_SCHEMA, 1 FROM DUMMY"), [[SCHEMA, 1]]);
    equal(engineUser, LIVE.user);
    await close(handle);
    return serverVersion;
  });
  await check("opens through the system database's port with Database", async () => {
    const { handle } = await open({ ...live, port: input.systemPort, database: "hxe" });
    equal(await rowsOf(handle, "SELECT DATABASE_NAME FROM SYS.M_DATABASE"), [["HXE"]]);
    await close(handle);
  });
  await check("a database that is not there is told", () =>
    refusedWith("Database NOPE does not exist", open({ ...live, port: input.systemPort, database: "NOPE" })),
  );
  await check("a tenant behind a tunnel that does not reach it is told", () =>
    refusedWith(
      "which the SSH tunnel does not reach",
      open(
        { ...live, port: input.systemPort, database: "HXE" },
        { tunnelFarEnd: { host: "hxe", port: input.systemPort } },
      ),
    ),
  );
  await check("a wrong password is refused", () =>
    refusedWith("Sign-in failed", open({ ...live, password: "Not-this-1" })),
  );
  await check("a user nobody knows is refused in the same words", () =>
    refusedWith("Sign-in failed", open({ ...live, user: "NOBODY" })),
  );
  await check("a schema that is not there is told", () =>
    refusedWith("Schema nope does not exist", open({ ...live, schema: "nope" })),
  );
  await check("a password that has to be changed first is told", () => refusal(open({ ...admin, ...NEW })));
}

/** The certificate of the tenant's own authority, which a new tenant makes about a minute after its start. */
async function authority(): Promise<string> {
  const until = performance.now() + 5 * 60_000;
  while (performance.now() < until) {
    // oxlint-disable-next-line no-await-in-loop -- each turn looks again.
    const [row] = await rowsOf(
      observer,
      "SELECT TO_VARCHAR(CERTIFICATE) FROM SYS.CERTIFICATES WHERE CERTIFICATE_NAME = '_SYS_CLIENTPKI_ROOT_CERT'",
    );
    if (row !== undefined) return String(row[0]);
    // oxlint-disable-next-line no-await-in-loop -- the wait between two looks.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error("The tenant made no certificate within 5 minutes.");
}

async function encrypted(): Promise<void> {
  const caCert = await authority();
  const named = { tunnelFarEnd: { host: "hxe", port: input.port } };
  await check("TLS without a check of the certificate says so", async () => {
    const { handle, cautions } = await open(live, { tls: { mode: "require" } });
    equal(cautions, [{ id: "unverified-tls" }]);
    await close(handle);
  });
  for (const mode of ["verify-ca", "verify-full"]) {
    // oxlint-disable-next-line no-await-in-loop -- one check follows another.
    await check(`TLS with ${mode}, the server's authority and its name`, async () => {
      const { handle } = await open(live, { tls: { mode, caCert }, ...named });
      const [facts] = await rowsOf(
        handle,
        "SELECT COUNT(*) FROM SYS.M_CONNECTIONS WHERE CONNECTION_ID = CURRENT_CONNECTION AND IS_ENCRYPTED = 'TRUE'",
      );
      equal(facts, [1]);
      await close(handle);
    });
  }
  await check("TLS with another name is refused", () => refusal(open(live, { tls: { mode: "verify-full", caCert } })));
  await check("TLS with an authority nobody knows is refused", () =>
    refusal(open(live, { tls: { mode: "verify-system" }, ...named })),
  );
}

async function onlyEncrypted(): Promise<void> {
  const { handle } = await open({ ...admin, port: input.systemPort }, { tls: { mode: "require" } });
  const enforce = (value: string) =>
    start(
      handle,
      `ALTER SYSTEM ALTER CONFIGURATION ('global.ini','SYSTEM') SET ('communication','sslenforce') = '${value}' WITH RECONFIGURE`,
    );
  try {
    await enforce("true");
    await check("a server that takes only TLS says so to a plain sign-in", () => refusedWith("takes only TLS", open()));
    await check("and takes one over TLS", async () => {
      const { handle: over } = await open(live, { tls: { mode: "require" } });
      await close(over);
    });
  } finally {
    await enforce("false");
    await close(handle);
  }
}

async function values(handle: Loose): Promise<void> {
  const cells: readonly (readonly [string, unknown])[] = [
    ["CAST(255 AS TINYINT)", 255],
    ["CAST(-32768 AS SMALLINT)", -32_768],
    ["CAST('9223372036854775807' AS BIGINT)", "9223372036854775807"],
    ["CAST('9007199254740991' AS BIGINT)", 9_007_199_254_740_991],
    ["CAST('-1234567890123456789012345678.0123456789' AS DECIMAL(38,10))", "-1234567890123456789012345678.0123456789"],
    ["TO_DECIMAL('1.5')", "1.5"],
    ["TO_SMALLDECIMAL('1E100')", "1e100"],
    ["TO_REAL('0.1')", 0.1],
    ["TO_DOUBLE('0.1')", 0.1],
    ["TO_BOOLEAN(1)", true],
    ["CAST(NULL AS BOOLEAN)", null],
    ["DATE '1582-10-04'", "1582-10-04"],
    ["DATE '1582-10-15'", "1582-10-15"],
    ["TIME '23:59:59'", "23:59:59"],
    ["TO_SECONDDATE('2024-02-29 01:02:03')", "2024-02-29 01:02:03"],
    ["TO_TIMESTAMP('2024-02-29 01:02:03.1234567')", "2024-02-29 01:02:03.1234567"],
    ["'é😀'", "é😀"],
    ["X'00FF'", String.raw`\x00ff`],
    ["TO_ALPHANUM('0012')", "0012"],
    ["TO_NCLOB('é😀')", "é😀"],
    ["TO_BLOB(X'00FF')", String.raw`\x00ff`],
    ["NEW ST_POINT(1, 2).ST_ASWKT()", "POINT (1 2)"],
    ["CAST(NULL AS NVARCHAR(5))", null],
  ];
  await check("each type is read as the server writes it", async () => {
    const [row] = await rowsOf(handle, `SELECT ${cells.map(([sql]) => sql).join(", ")} FROM DUMMY`);
    equal(
      row,
      cells.map(([, value]) => value),
    );
  });
  await check("parameters go in and come back", async () => {
    const params = [1, "é😀'", null, 1.25];
    const statement = "SELECT TO_INTEGER(?), TO_NVARCHAR(?), TO_NVARCHAR(?), TO_DECIMAL(?, 5, 2) FROM DUMMY";
    equal(await rowsOf(handle, statement, { params }), [[1, "é😀'", null, "1.25"]]);
    await start(handle, "INSERT INTO DOCUMENTS (ID, BYTES) VALUES (0, ?)", { params: [Buffer.from([0, 255])] });
    equal(await rowsOf(handle, "SELECT BYTES FROM DOCUMENTS WHERE ID = 0"), [[String.raw`\x00ff`]]);
  });
  await check("another number of parameters is told", () =>
    refusedWith("takes 1 parameters and was given 2", start(handle, "SELECT ? FROM DUMMY", { params: [1, 2] })),
  );
}

async function documents(handle: Loose): Promise<void> {
  const words = "é😀x".repeat(400_000);
  await check("a long text and long bytes are read whole, and their size is told first", async () => {
    await start(handle, "INSERT INTO DOCUMENTS (ID, WORDS, BYTES) VALUES (1, ?, ?)", {
      params: [words, Buffer.alloc(3_000_000, 7)],
    });
    const [source] = (await start(handle, "SELECT WORDS, BYTES FROM DOCUMENTS WHERE ID = 1")).results;
    const told = await pull(source);
    if (!(told.nextRowBytes > 6_000_000)) throw new Error(`the row was told as ${told.nextRowBytes} bytes`);
    const [row] = await allOf(source);
    equal([row?.[0] === words, String(row?.[1]).length], [true, 6_000_002]);
  });
  await check("the server's TEXT is read whole over more than one piece", async () => {
    const text = "Größe und 漢字 ".repeat(2_000);
    await start(handle, "INSERT INTO DOCUMENTS (ID, LONG) VALUES (2, ?)", { params: [text] });
    equal((await rowsOf(handle, "SELECT LONG FROM DOCUMENTS WHERE ID = 2"))[0]?.[0] === text, true);
  });
  await check("a value of more than 16 MiB is refused with its column", async () => {
    await start(handle, "INSERT INTO DOCUMENTS (ID, WORDS) VALUES (3, ?)", { params: ["x".repeat(9_000_000)] });
    await start(handle, "UPDATE DOCUMENTS SET WORDS = WORDS || WORDS WHERE ID = 3");
    return refusedWith("Column WORDS holds a value of", rowsOf(handle, "SELECT WORDS FROM DOCUMENTS WHERE ID = 3"));
  });
}

async function results(handle: Loose): Promise<void> {
  const series = (rows: number): string =>
    `SELECT TO_INTEGER(ELEMENT_NUMBER) N FROM SERIES_GENERATE_INTEGER(1, 0, ${rows}) ORDER BY 1`;
  await check("100,000 rows are each read once and in order", async () => {
    const rows = await rowsOf(handle, series(100_000), { page: { unlimited: true } });
    equal([rows.length, rows.every(([n], index) => n === index + 1)], [100_000, true]);
  });
  await check("a page is one row more than was asked for, and its cursor is closed", async () => {
    equal((await rowsOf(handle, series(100_000), { page: { limit: 100, offset: 0 }, scope: "a" })).length, 101);
    await until(async () => (await statementsOf(LIVE.user, "SUSPENDED")) === 0, "the end of the cursor");
  });
  await check("a source closed before its end leaves no cursor", async () => {
    const [source] = (await start(handle, series(100_000), { page: { unlimited: true }, scope: "a" })).results;
    await pull(source, 10);
    await source.close();
    await until(async () => (await statementsOf(LIVE.user, "SUSPENDED")) === 0, "the end of the cursor");
  });
  await check("a procedure answers each of its results", async () => {
    const statement = "DO BEGIN SELECT 1 A FROM DUMMY; SELECT 2 B, 3 C FROM DUMMY; END";
    const { results: sources } = await start(handle, statement);
    const rows: unknown[] = [];
    // oxlint-disable-next-line no-await-in-loop -- one result follows another.
    for (const source of sources) rows.push(await allOf(source));
    equal(rows, [[[1]], [[2, 3]]]);
  });
  await check("a fault is told with its place", async () => {
    const error = await start(handle, "SELECT NOPE FROM DUMMY").then(
      () => undefined,
      (thrown: Loose) => thrown,
    );
    if (!note(String(error?.message)).includes("invalid column name")) throw new Error(String(error?.message));
  });
}

const SLOW = "DO BEGIN USING SQLSCRIPT_SYNC AS SYNC; CALL SYNC:SLEEP_SECONDS(60); END";
const PAUSE = SLOW.replace("60", "1");
const BUSY =
  "SELECT COUNT(*) FROM SERIES_GENERATE_INTEGER(1, 0, 1000000) A, SERIES_GENERATE_INTEGER(1, 0, 1000000) B WHERE MOD(A.ELEMENT_NUMBER * B.ELEMENT_NUMBER, 7) = 1";

async function stops(): Promise<void> {
  for (const [name, statement] of Object.entries({ sleeping: SLOW, busy: BUSY })) {
    // oxlint-disable-next-line no-await-in-loop -- one check follows another.
    await check(`a cancel ends a ${name} statement on the server`, async () => {
      const { handle } = await open();
      const before = await connectionsOf(LIVE.user);
      const running = refusedWith("cancelled", start(handle, statement, { runId: "slow", scope: "s" }));
      await until(async () => (await statementsOf(LIVE.user, "ACTIVE")) > 0, "the statement");
      equal(await impl.console.cancel(handle, { runId: "slow" }, context()), { cancelled: true });
      await running;
      const time = await until(async () => (await connectionsOf(LIVE.user)) <= before, "the end of its connection");
      equal(await statementsOf(LIVE.user, "ACTIVE"), 0);
      await close(handle);
      await noneLeft("the close");
      return `gone after ${time} ms`;
    });
  }
  await check("a cancel of a statement that waits leaves the one that runs, and their connection", async () => {
    const { handle } = await open();
    const connection = "SELECT CURRENT_CONNECTION FROM DUMMY";
    const before = await rowsOf(handle, connection, { scope: "s" });
    const running = start(handle, PAUSE, { scope: "s" });
    await until(async () => (await statementsOf(LIVE.user, "ACTIVE")) > 0, "the statement");
    const waiting = refusedWith("cancelled", start(handle, "SELECT 1 FROM DUMMY", { scope: "s", runId: "waits" }));
    await impl.console.cancel(handle, { runId: "waits" }, context());
    await waiting;
    await running;
    equal(await rowsOf(handle, connection, { scope: "s" }), before);
    await close(handle);
  });
  await check("a run whose connection was lost has its next statement refused once", async () => {
    const { handle } = await open();
    const [[connection]] = (await rowsOf(handle, "SELECT CURRENT_CONNECTION FROM DUMMY", { scope: "s" })) as [
      [unknown],
    ];
    await start(observer, `ALTER SYSTEM DISCONNECT SESSION '${String(connection)}'`);
    await until(async () => (await connectionsOf(LIVE.user)) === 1, "the end of the connection");
    const message = await refusedWith("Nothing was sent", start(handle, "SELECT 1 FROM DUMMY", { scope: "s" }));
    equal(await rowsOf(handle, "SELECT 1 FROM DUMMY", { scope: "s" }), [[1]]);
    await close(handle);
    return message;
  });
  await check("an open that is stopped at any moment leaves no connection", async () => {
    let stopped = 0;
    for (let ms = 0; ms <= 30; ms += 1) {
      const stop = new AbortController();
      setTimeout(() => stop.abort(), ms);
      // oxlint-disable-next-line no-await-in-loop -- one opening after another.
      const opening = await open({ ...live, port: input.systemPort, database: "HXE" }, {}, stop.signal).catch(() => {
        stopped += 1;
      });
      // oxlint-disable-next-line no-await-in-loop -- one opening after another.
      if (opening !== undefined) await close(opening.handle);
    }
    const time = await noneLeft("the stopped openings");
    return `${stopped} of 31 were stopped, none left after ${time} ms`;
  });
  await check("a closed handle leaves no connection of its scopes, its transaction and its open results", async () => {
    const { handle } = await open();
    await rowsOf(handle, "SELECT 1 FROM DUMMY", { scope: "a" });
    await start(handle, "SELECT ELEMENT_NUMBER FROM SERIES_GENERATE_INTEGER(1, 0, 100000)", { scope: "b" });
    await impl.console.transaction(handle, { action: "begin" }, context());
    equal(await connectionsOf(LIVE.user), 4);
    await close(handle);
    return `none left after ${await noneLeft("the close")} ms`;
  });
}

async function transactions(handle: Loose): Promise<void> {
  const act = (action: string) => impl.console.transaction(handle, { action }, context());
  const inside = { transaction: true };
  const children = async (request: object = {}) =>
    (await rowsOf(handle, "SELECT COUNT(*) FROM CHILD", request))[0]?.[0];
  await check("a transaction holds rows and DDL until its end", async () => {
    const before = await children();
    await act("begin");
    await start(handle, "INSERT INTO CHILD (PARENT) VALUES (NULL)", inside);
    await start(handle, "CREATE TABLE MADE (A INTEGER)", inside);
    equal([await children(inside), await children()], [Number(before) + 1, before]);
    equal(await act("rollback"), { sessionState: "not-in-transaction" });
    equal(await children(), before);
    await refusedWith("invalid table name", rowsOf(handle, "SELECT * FROM MADE"));
    await act("begin");
    await start(handle, "INSERT INTO CHILD (PARENT) VALUES (NULL)", inside);
    await act("commit");
    equal(await children(), Number(before) + 1);
  });
  await check("a transaction that ended by itself takes no more statements", async () => {
    await act("begin");
    const { sessionState } = await start(handle, "DO BEGIN COMMIT; END", inside);
    equal(sessionState, "not-in-transaction");
    return refusal(start(handle, "INSERT INTO CHILD (PARENT) VALUES (NULL)", inside));
  });
  await check("a statement that waited behind the end of its transaction is not run", async () => {
    const before = await children();
    await act("begin");
    const running = start(handle, PAUSE, inside);
    await until(async () => (await statementsOf(LIVE.user, "ACTIVE")) > 0, "the statement");
    const commit = act("commit");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const late = refusal(start(handle, "INSERT INTO CHILD (PARENT) VALUES (NULL)", inside));
    await Promise.all([running, commit]);
    const message = await late;
    equal(await children(), before);
    return message;
  });
  await check("the plan of a statement is read and nothing of it is kept or run", async () => {
    const before = await children();
    const { results: planned } = await start(handle, "DELETE FROM CHILD", { plan: true });
    if ((await allOf(planned[0])).length === 0) throw new Error("the plan is empty");
    equal(await children(), before);
    equal(await rowsOf(handle, "SELECT COUNT(*) FROM SYS.EXPLAIN_PLAN_TABLE"), [[0]]);
  });
}

async function readOnly(): Promise<void> {
  const { handle } = await open(live, { policy: { ...EDITOR, refuseWrites: true } });
  await check("a read-only connection reads", async () => {
    equal((await rowsOf(handle, 'SELECT COUNT(*) FROM "a/b ""T"""'))[0], [0]);
    equal(await rowsOf(handle, "WITH X AS (SELECT DOUBLED(2) A FROM DUMMY) SELECT A FROM X"), [[4]]);
  });
  await check("a read-only connection sends no write", async () => {
    const before = await count(
      `SELECT EXECUTION_COUNT FROM SYS.M_SQL_PLAN_CACHE WHERE USER_NAME = '${LIVE.user}' AND STATEMENT_STRING LIKE 'DELETE FROM CHILD%' UNION ALL SELECT 0 FROM DUMMY`,
    );
    const writes = [
      "DELETE FROM CHILD",
      "SELECT NUMBERS.NEXTVAL FROM DUMMY",
      "SET SCHEMA SYS",
      "SELECT 1 FROM DUMMY; DROP TABLE CHILD",
    ];
    // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
    for (const statement of writes) await refusedWith("Nothing was sent", start(handle, statement));
    const after = await count(
      `SELECT EXECUTION_COUNT FROM SYS.M_SQL_PLAN_CACHE WHERE USER_NAME = '${LIVE.user}' AND STATEMENT_STRING LIKE 'DELETE FROM CHILD%' UNION ALL SELECT 0 FROM DUMMY`,
    );
    equal(after, before);
  });
  await close(handle);
}

async function tree(handle: Loose): Promise<void> {
  const ask = (request: object) => impl.objects.tree(handle, request, context());
  await check("the tree lists each kind, and the source of each is read", async () => {
    const { containers } = await ask({ action: "containers" });
    if (!containers.some((each: Loose) => each.name === SCHEMA && each.isSessionDefault)) throw new Error("no schema");
    const { counts } = await ask({ action: "count", container: [SCHEMA] });
    const listed: string[] = [];
    for (const [kind, { count: number }] of Object.entries<Loose>(note(counts))) {
      // oxlint-disable-next-line no-await-in-loop -- one kind follows another.
      const { objects } = await ask({ action: "list", container: [SCHEMA], kind });
      equal(objects.length, number);
      for (const { path, name } of note(objects)) {
        // oxlint-disable-next-line no-await-in-loop -- one object follows another.
        const { parts } = await impl.objects.source(handle, { path, kind }, context());
        if (!note(parts)[0]?.text) throw new Error(`${kind} ${name}: ${parts[0]?.unavailable}`);
        listed.push(name);
      }
    }
    equal(
      listed.toSorted(),
      ["CHILD", "CHOOSE", "DOCUMENTS", "DOUBLED", "NAMES", "NUMBERS", "OTHER", "STAMP", 'a/b "T"'].toSorted(),
    );
  });
  await check("a table is described with its keys, and all of them at once", async () => {
    const { detail } = await ask({ action: "describe", path: [SCHEMA, "CHILD"], kind: "table" });
    equal(note(detail).foreignKeys, [
      { columnName: "PARENT", referencedTable: 'a/b "T"', referencedPath: [SCHEMA, 'a/b "T"'], referencedColumn: "ID" },
    ]);
    const { detail: parent } = await ask({ action: "describe", path: [SCHEMA, 'a/b "T"'], kind: "table" });
    equal(
      note(parent).columns.map(({ name, type, isPrimary }: Loose) => [name, type, isPrimary]),
      [
        ["ID", "INTEGER", true],
        ["NAME", "NVARCHAR(20)", false],
        ["AMOUNT", "DECIMAL(10,2)", false],
      ],
    );
    equal((await ask({ action: "describeMany", container: [SCHEMA], kind: "table" })).details.length, 3);
  });
}

async function panels(handle: Loose): Promise<void> {
  const panel = (on: Loose, request: object) => impl.monitoring.panel(on, request, context());
  await check("a user of few rights is told what is not known, not zero", async () => {
    const { overview } = note(await panel(handle, { panel: "overview" }));
    equal([overview.activeConnections, overview.databaseSizeBytes], [undefined, undefined]);
    const { activeSessions } = note(await panel(handle, { panel: "activeSessions", limit: 50 }));
    equal([...new Set(activeSessions.map(({ user }: Loose) => user))], [LIVE.user]);
    note(await impl.health(handle, context()));
  });
  await check("an administrator is shown the sizes, the sessions and the slow statements", async () => {
    const { overview } = note(await panel(observer, { panel: "overview" }));
    if (!(overview.databaseSizeBytes > 0 && overview.activeConnections > 0)) throw new Error("no size");
    const { slowQueries } = note(await panel(observer, { panel: "slowQueries", limit: 100 }));
    const { tables } = note(await panel(observer, { panel: "tables", schema: SCHEMA }));
    equal([slowQueries.length > 0, tables.length], [true, 3]);
    return `${overview.databaseSize}, ${overview.activeConnections} connections`;
  });
}

console.log(`\nSAP HANA under ${runtime}`);
try {
  await seed();
  await signIns();
  await encrypted();
  const { handle } = await open();
  await values(handle);
  await documents(handle);
  await results(handle);
  await transactions(handle);
  await tree(handle);
  await panels(handle);
  await close(handle);
  await noneLeft("the checks before");
  await readOnly();
  await stops();
  await onlyEncrypted();
  await check("no password is in anything the package said", async () => {
    const secrets = [LIVE.password, NEW.password, input.password];
    equal(
      seen.filter((each) => secrets.some((password) => each.includes(password))),
      [],
    );
  });
} finally {
  await dropAll();
  await close(observer);
}
console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
