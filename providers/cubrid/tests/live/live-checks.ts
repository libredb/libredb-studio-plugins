/**
 * The live check's own checks: the package's built bundle against a real server, run once under Bun and once under
 * Node.js. This file imports nothing of the package but the bundle it is given, so Node.js runs it as it is.
 *
 * Its one argument is a JSON file (cubrid-live.ts writes it) with the bundle's path, the ports of the three brokers and
 * the passwords of the two users. It prints one line for each check, never a password, and exits with 1 when one failed.
 */
import { lookup } from "node:dns";
import { readFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

interface Input {
  readonly bundle: string;
  readonly release: string;
  readonly port: number;
  readonly tlsPort: number;
  readonly readerPort: number;
  readonly caCert: string;
  readonly database: string;
  readonly latin: string;
  readonly owner: string;
  readonly passwords: { readonly shop: string; readonly clerk: string };
}

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Input;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
const { impl } = record;

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
/** Everything the package answered or refused, to look for the passwords in. */
const seen: string[] = [];
let failed = 0;
let passed = 0;

const CALL_MS = 90_000;
const context = (signal = AbortSignal.timeout(CALL_MS)) => ({
  deadline: Date.now() + CALL_MS,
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

const admin = {
  host: "127.0.0.1",
  port: input.port,
  database: input.database,
  user: "dba",
  password: "",
  allowInsecureAuth: true,
};
const shop = { ...admin, user: "shop", password: input.passwords.shop };
const clerk = { ...admin, user: "clerk", password: input.passwords.clerk };

function note<T>(answer: T): T {
  seen.push(JSON.stringify(answer) ?? "");
  return answer;
}

async function open(connection: object = shop, rest: object = {}, signal?: AbortSignal): Promise<Loose> {
  const answer = await impl.open({
    ...context(signal),
    engine: "cubrid",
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
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
const cancel = (handle: Loose, runId: string) => impl.console.cancel(handle, { runId }, context());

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
    await pause(50);
  }
  return Math.round(performance.now() - started);
}

/** The administrator's connection, which asks the server what the others are doing. */
const { handle: observer } = await open(admin);
/** How many sessions of a user have a transaction open, or a statement at work where `isAtWork` says so. */
async function busy(user: string, isAtWork = false): Promise<number> {
  const statement = `SHOW TRANSACTION TABLES WHERE Client_db_user = '${user.toUpperCase()}' AND ${isAtWork ? "Query_start_time" : "Tran_start_time"} IS NOT NULL`;
  return (await rowsOf(observer, statement)).length;
}
const atWork = (user = "shop") => until(async () => (await busy(user, true)) > 0, "the statement");
const nothingOpen = (user = "shop") => until(async () => (await busy(user)) === 0, "the end of every transaction");

/** A way to the broker that counts the connections open on it, for what a stopped call leaves behind. */
async function counted(port: number) {
  const pairs = new Set<Socket>();
  let made = 0;
  const server = createServer((client) => {
    const far = connect(port, "127.0.0.1");
    made += 1;
    pairs.add(client);
    const end = (): void => {
      pairs.delete(client);
      client.destroy();
      far.destroy();
    };
    for (const socket of [client, far]) socket.on("close", end).on("error", end);
    client.pipe(far).pipe(client);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as { port: number }).port,
    open: () => pairs.size,
    made: () => made,
    noneLeft: () => until(async () => pairs.size === 0, "the end of every connection"),
    stop: () => server.close(),
  };
}

const BIG_ROWS = 300_000;

async function seed(): Promise<void> {
  const { handle } = await open();
  const statements = [
    "DROP TABLE IF EXISTS big, docs, moves, lk, made",
    "CREATE TABLE big (id INT PRIMARY KEY, s VARCHAR(100))",
    `INSERT INTO big SELECT ROWNUM, 'row ' || ROWNUM FROM db_attribute a, db_attribute b, db_class d WHERE ROWNUM <= ${BIG_ROWS}`,
    "CREATE TABLE docs (id INT PRIMARY KEY, words CLOB, bytes BLOB)",
    "CREATE TABLE moves (id INT, s VARCHAR(100))",
    "CREATE TABLE lk (id INT PRIMARY KEY, v INT)",
    "INSERT INTO lk VALUES (1, 1), (2, 1)",
  ];
  // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
  for (const statement of statements) await start(handle, statement);
  await close(handle);
}

async function signIns(): Promise<void> {
  await check("opens and says which release answered", async () => {
    const { handle, serverVersion, engineUser, cautions } = await open();
    equal([await rowsOf(handle, "SELECT 1"), engineUser, cautions], [[[1]], "SHOP", undefined]);
    equal(serverVersion.startsWith(`${input.release}.`), true);
    await close(handle);
    return serverVersion;
  });
  const wrong: readonly (readonly [string, string, object])[] = [
    ["a wrong password", "The password is wrong or missing.", { password: "not-this-one" }],
    ["a user nobody knows", "This user does not exist", { user: "nobody" }],
    ["a database that is not there", "nope", { database: "nope" }],
  ];
  for (const [name, words, rest] of wrong) {
    // oxlint-disable-next-line no-await-in-loop -- one check follows another.
    await check(`${name} is refused`, () => refusedWith(words, open({ ...shop, ...rest })));
  }
}

async function encrypted(): Promise<void> {
  const over = { ...shop, port: input.tlsPort, allowInsecureAuth: false };
  const named = { tunnelFarEnd: { host: "localhost", port: input.tlsPort } };
  const { caCert } = input;
  await check("TLS without a check of the certificate says so", async () => {
    const { handle, cautions } = await open(over, { tls: { mode: "require" } });
    equal([await rowsOf(handle, "SELECT 1"), cautions], [[[1]], [{ id: "unverified-tls" }]]);
    await close(handle);
  });
  for (const mode of ["verify-ca", "verify-full"]) {
    // oxlint-disable-next-line no-await-in-loop -- one check follows another.
    await check(`TLS with ${mode} opens, reads and cancels`, async () => {
      const { handle, cautions } = await open(over, { tls: { mode, caCert }, ...named });
      equal(cautions, undefined);
      equal((await rowsOf(handle, "SELECT id FROM big", { page: { unlimited: true } })).length, BIG_ROWS);
      const running = refusedWith("cancelled", start(handle, SLOW, { runId: "slow" }));
      await atWork();
      equal(await cancel(handle, "slow"), { cancelled: true });
      await running;
      await close(handle);
    });
  }
  await check("TLS with an authority nobody knows is refused", () =>
    refusal(open(over, { tls: { mode: "verify-system" }, ...named })),
  );
  await check("TLS against a broker without it says so", () =>
    refusedWith("SSL mode disable", open({ ...shop }, { tls: { mode: "require" } })),
  );
  await check("no TLS against a broker that takes only TLS says so", () =>
    refusedWith("Choose an SSL mode", open({ ...over, allowInsecureAuth: true })),
  );
}

async function values(handle: Loose): Promise<void> {
  const cells: readonly (readonly [string, unknown])[] = [
    ["CAST(-32768 AS SMALLINT)", -32_768],
    ["CAST(-2147483648 AS INTEGER)", -2_147_483_648],
    ["CAST('9223372036854775807' AS BIGINT)", "9223372036854775807"],
    ["CAST('9007199254740991' AS BIGINT)", 9_007_199_254_740_991],
    ["CAST('-1234567890123456789012345678.0123456789' AS NUMERIC(38,10))", "-1234567890123456789012345678.0123456789"],
    ["CAST(0.1 AS FLOAT)", 0.1],
    ["CAST(0.1 AS DOUBLE)", 0.1],
    ["CAST(1.5 AS MONETARY)", 1.5],
    ["DATE'0001-01-01'", "0001-01-01"],
    ["DATE'9999-12-31'", "9999-12-31"],
    ["TIME'23:59:59'", "23:59:59"],
    ["TIMESTAMP'2024-02-29 01:02:03'", "2024-02-29 01:02:03"],
    ["DATETIME'2024-02-29 01:02:03.045'", "2024-02-29 01:02:03.045"],
    ["'\u00e9\ud55c'", "\u00e9\ud55c"],
    ["CAST('ab' AS CHAR(4))", "ab  "],
    ["X'00FF'", String.raw`\x00ff`],
    ["{1, 2, 2}", [1, 2, 2]],
    ["CAST({3, 1, 1} AS SET(INT))", [1, 3]],
    ["CAST({'a', NULL} AS SEQUENCE(VARCHAR(5)))", ["a", null]],
    [`JSON_OBJECT('a', 1)`, `{"a":1}`],
    ["CAST(NULL AS VARCHAR(5))", null],
  ];
  await check("each type is read as the server writes it", async () => {
    // One at a time, so that a failure names its type.
    for (const [sql, value] of cells) {
      // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
      equal([sql, (await rowsOf(handle, `SELECT ${sql}`))[0]?.[0]], [sql, value]);
    }
  });
  await check("a CLOB of 5 MB and a BLOB are read whole", async () => {
    const words = "0123456789".repeat(500_000);
    const scope = "docs";
    await start(handle, "SET SYSTEM PARAMETERS 'string_max_size_bytes=8388608'", { scope });
    await start(
      handle,
      "INSERT INTO docs VALUES (1, CHAR_TO_CLOB(REPEAT('0123456789', 500000)), BIT_TO_BLOB(X'00FF')), (2, CHAR_TO_CLOB('\u00e9\ud55c'), NULL)",
      { scope },
    );
    const [large, small] = await rowsOf(handle, "SELECT words, bytes FROM docs ORDER BY id");
    equal([large?.[0] === words, large?.[1]], [true, String.raw`\x00ff`]);
    equal(small, ["\u00e9\ud55c", null]);
  });
  await check("a database that keeps iso88591 is read right with Text encoding, and warned about without", async () => {
    const latin = { ...admin, database: input.latin };
    const { handle: plain, cautions } = await open(latin);
    equal(cautions, [{ id: "text-iso88591" }]);
    await close(plain);
    const { handle: right, cautions: none } = await open({ ...latin, textEncoding: "iso-8859-1" });
    equal(none, undefined);
    await start(right, "DROP TABLE IF EXISTS words");
    await start(right, "CREATE TABLE words (w VARCHAR(10))");
    await start(right, "INSERT INTO words VALUES ('Gr\u00f6\u00dfe')");
    equal(await rowsOf(right, "SELECT w, CHAR_LENGTH(w) FROM words WHERE w = 'Gr\u00f6\u00dfe'"), [
      ["Gr\u00f6\u00dfe", 5],
    ]);
    await refusal(start(right, "INSERT INTO words VALUES ('\ud55c')"));
    await close(right);
  });
}

async function results(handle: Loose): Promise<void> {
  await check(`${BIG_ROWS} rows are each read once and in order`, async () => {
    const rows = await rowsOf(handle, "SELECT id FROM big ORDER BY id", { page: { unlimited: true } });
    equal([rows.length, rows.every(([id], index) => id === index + 1)], [BIG_ROWS, true]);
  });
  await check("a collection of 70,000 is a list, and one of 260,000 is text that says so", async () => {
    const list = (count: number) => `SELECT LIST(SELECT id FROM big WHERE id <= ${count}) AS many`;
    const counts = (values: unknown[], count: number) =>
      [values.length, values[0], values.at(-1)].join() === `${count},1,${count}`;
    equal(counts((await rowsOf(handle, list(70_000)))[0]?.[0] as unknown[], 70_000), true);
    const [source] = (await start(handle, list(260_000))).results;
    const batches = [await pull(source), await pull(source)];
    equal([batches[0].rows.length, batches[0].nextRowBytes > 1_048_576], [0, true]);
    equal(counts(JSON.parse(batches[1].rows[0][0]), 260_000), true);
    equal(JSON.stringify(await source.close()).includes("shows them as text"), true);
  });
  await check("a source closed before its end leaves no transaction and its connection answers on", async () => {
    const request = { page: { unlimited: true }, scope: "a" };
    const [source] = (await start(handle, "SELECT * FROM big", request)).results;
    await pull(source, 10);
    await source.close();
    equal(await rowsOf(handle, "SELECT 1", { scope: "a" }), [[1]]);
    await nothingOpen();
  });
  await check("a write is counted, and a fault is told with its place", async () => {
    const { results: written } = await start(handle, "INSERT INTO moves VALUES (1, 'a'), (2, 'b')");
    equal(written[0].rowCount, 2);
    equal(await rowsOf(handle, "SELECT COUNT(*) FROM moves"), [[2]]);
    await start(handle, "DELETE FROM moves");
    return refusal(start(handle, "SELECT nope FROM big"));
  });
}

const SLOW = "SELECT COUNT(*) FROM big a, big b WHERE a.id + b.id = 7 AND a.s <> b.s";
const SLOW_WRITE = "INSERT INTO moves SELECT a.id, b.s FROM big a, big b WHERE MOD(a.id, 100) = MOD(b.id, 100)";

async function stops(): Promise<void> {
  for (const [name, statement] of Object.entries({ SELECT: SLOW, INSERT: SLOW_WRITE })) {
    // oxlint-disable-next-line no-await-in-loop -- one check follows another.
    await check(`a cancel ends a running ${name}, keeps none of it, and the next statement is whole`, async () => {
      const { handle } = await open();
      const running = refusedWith("cancelled", start(handle, statement, { runId: "slow", scope: "s" }));
      await atWork();
      await pause(300);
      const started = performance.now();
      equal(await cancel(handle, "slow"), { cancelled: true });
      await running;
      const time = Math.round(performance.now() - started);
      equal(await rowsOf(handle, "SELECT COUNT(*) FROM moves", { scope: "s" }), [[0]]);
      await nothingOpen();
      await close(handle);
      return `ended after ${time} ms`;
    });
  }
  await check("a cancel ends a statement that waits for a lock, and the one that holds it is untouched", async () => {
    const { handle } = await open();
    await impl.console.transaction(handle, { action: "begin" }, context());
    await start(handle, "UPDATE lk SET v = 2 WHERE id = 1", { transaction: true });
    const waiting = refusedWith("cancelled", start(handle, "UPDATE lk SET v = 3 WHERE id = 1", { runId: "waits" }));
    await pause(500);
    equal(await cancel(handle, "waits"), { cancelled: true });
    await waiting;
    await impl.console.transaction(handle, { action: "commit" }, context());
    equal(await rowsOf(handle, "SELECT v FROM lk WHERE id = 1"), [[2]]);
    await close(handle);
  });
  await check("twenty statements in a row that end about when they are cancelled hit no next one", async () => {
    const { handle } = await open();
    let cancelled = 0;
    for (let turn = 0; turn < 20; turn += 1) {
      const running = rowsOf(handle, "SELECT COUNT(*) FROM big WHERE s LIKE '%7%'", { runId: `r${turn}`, scope: "s" });
      const ended = running.catch((error: Error) => {
        if (!error.message.includes("cancelled")) throw error;
        cancelled += 1;
      });
      // oxlint-disable-next-line no-await-in-loop -- one turn follows another.
      await pause(turn * 6);
      // oxlint-disable-next-line no-await-in-loop -- one turn follows another.
      await Promise.all([ended, cancel(handle, `r${turn}`)]);
      // oxlint-disable-next-line no-await-in-loop -- one turn follows another.
      equal(await rowsOf(handle, "SELECT COUNT(*) FROM big WHERE id > 0", { scope: "s" }), [[BIG_ROWS]]);
    }
    await close(handle);
    return `${cancelled} of 20 were cancelled`;
  });
  await check("an open that is stopped at any moment leaves no connection", async () => {
    const way = await counted(input.port);
    let stopped = 0;
    for (let ms = 0; ms <= 30; ms += 1) {
      const stop = new AbortController();
      setTimeout(() => stop.abort(), ms);
      // oxlint-disable-next-line no-await-in-loop -- one opening after another.
      const opening = await open({ ...shop, port: way.port }, {}, stop.signal).catch(() => {
        stopped += 1;
      });
      // oxlint-disable-next-line no-await-in-loop -- one opening after another.
      if (opening !== undefined) await close(opening.handle);
    }
    const time = await way.noneLeft();
    way.stop();
    return `${stopped} of 31 were stopped, none left after ${time} ms`;
  });
  await check("a closed handle leaves no connection of its scopes, its transaction and its open results", async () => {
    const way = await counted(input.port);
    const { handle } = await open({ ...shop, port: way.port });
    await rowsOf(handle, "SELECT 1", { scope: "a" });
    await start(handle, "SELECT * FROM big", { scope: "b", page: { unlimited: true } });
    await impl.console.transaction(handle, { action: "begin" }, context());
    await start(handle, "UPDATE lk SET v = 9 WHERE id = 2", { transaction: true });
    const before = way.open();
    await close(handle);
    const time = await way.noneLeft();
    await nothingOpen();
    equal(await rowsOf(observer, "SELECT v FROM shop.lk WHERE id = 2"), [[1]]);
    way.stop();
    return `${before} were open, none left after ${time} ms`;
  });
}

async function transactions(handle: Loose): Promise<void> {
  const act = (action: string, on = handle) => impl.console.transaction(on, { action }, context());
  const inside = { transaction: true };
  const moves = async (request: object = {}) =>
    (await rowsOf(handle, "SELECT COUNT(*) FROM moves", request))[0]?.[0] as number;
  await check("a transaction holds rows and DDL until its end", async () => {
    const before = await moves();
    await act("begin");
    await start(handle, "INSERT INTO moves VALUES (1, 'a')", inside);
    equal([await moves(inside), await moves()], [before + 1, before]);
    await start(handle, "CREATE TABLE made (a INT)", inside);
    equal(await act("rollback"), { sessionState: "not-in-transaction" });
    equal(await moves(), before);
    await refusal(rowsOf(handle, "SELECT * FROM made"));
    await act("begin");
    await start(handle, "INSERT INTO moves VALUES (1, 'a')", inside);
    await act("commit");
    equal(await moves(), before + 1);
  });
  await check("a transaction the server ended for a deadlock takes no more statements", async () => {
    const { handle: other } = await open();
    const put = (on: Loose, id: number) => start(on, `UPDATE lk SET v = v + 1 WHERE id = ${id}`, inside);
    await act("begin");
    await act("begin", other);
    await put(handle, 1);
    await put(other, 2);
    const both = await Promise.allSettled([put(handle, 2), put(other, 1)]);
    const lost = both.map(({ status }) => status === "rejected");
    equal(lost.filter(Boolean).length, 1);
    const [loser, winner] = lost[0] === true ? [handle, other] : [other, handle];
    const message = await refusal(put(loser, 1));
    await act("commit", winner);
    await act("rollback", loser);
    await close(other);
    return message;
  });
  await check("a COMMIT typed inside ends it, and the next statement is not run", async () => {
    const before = await moves();
    await act("begin");
    await start(handle, "INSERT INTO moves VALUES (2, 'b')", inside);
    equal((await start(handle, "COMMIT", inside)).sessionState, "not-in-transaction");
    const message = await refusal(start(handle, "INSERT INTO moves VALUES (3, 'c')", inside));
    equal(await moves(), before + 1);
    return message;
  });
  await check("the plan of a DELETE is read and its rows are still there", async () => {
    const before = await moves();
    const { results: planned } = await start(handle, "DELETE FROM moves WHERE id > 0", { plan: true });
    const lines = await allOf(planned[0]);
    if (lines.length < 3) throw new Error("the plan is empty");
    equal(await moves(), before);
    return `${lines.length} lines`;
  });
}

async function readOnly(): Promise<void> {
  const policy = { ...EDITOR, refuseWrites: true };
  for (const [name, port] of [
    ["a broker that writes", input.port],
    ["a broker with ACCESS_MODE=RO", input.readerPort],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one broker follows another.
    const { handle } = await open({ ...shop, port }, { policy });
    // oxlint-disable-next-line no-await-in-loop -- one broker follows another.
    await check(`a read-only connection through ${name} reads, and writes nothing`, async () => {
      equal(await rowsOf(handle, "SELECT COUNT(*) FROM customer"), [[2]]);
      equal(await rowsOf(handle, "WITH x AS (SELECT MAX(id) m FROM big) SELECT m FROM x"), [[BIG_ROWS]]);
      equal((await rowsOf(handle, "SHOW TABLES")).length > 0, true);
      equal(await rowsOf(handle, "SELECT YEAR(DATE'2024-02-03'), TRUNCATE(1.29, 1), BIT_LENGTH('ab'), 1.5f, $100"), [
        [2024, "1.20", 16, 1.5, 100],
      ]);
      equal(await rowsOf(handle, "SELECT NTH_VALUE(id, 2) FROM FIRST OVER (ORDER BY id) FROM customer"), [[null], [2]]);
      equal(await rowsOf(handle, "VALUE (1), (2)"), [[1], [2]]);
      const look = "SELECT (SELECT COUNT(*) FROM shop.customer), current_val FROM db_serial WHERE name = 's_no'";
      const before = await rowsOf(observer, look);
      for (const statement of [
        "DELETE FROM customer",
        "SELECT s_no.NEXT_VALUE",
        "SELECT s_no->next_value",
        "SELECT * FROM shop.values@far",
        "SELECT f_java(1, 'a')",
        "CALL p_java(1, 2)",
        "SELECT INCR(id) FROM customer WHERE id = 1",
        "TRUNCATE customer",
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
        await refusedWith("read-only", start(handle, statement));
      }
      equal(await rowsOf(observer, look), before);
    });
    // oxlint-disable-next-line no-await-in-loop -- one broker follows another.
    await close(handle);
  }
  await check("the broker with ACCESS_MODE=RO refuses a write itself", async () => {
    const { handle } = await open({ ...shop, port: input.readerPort });
    const message = await refusal(start(handle, "DELETE FROM customer"));
    equal(await rowsOf(handle, "SELECT COUNT(*) FROM customer"), [[2]]);
    await close(handle);
    return message;
  });
}

async function tree(): Promise<void> {
  const container = [input.owner];
  for (const [user, connection] of Object.entries({ dba: admin, clerk })) {
    // oxlint-disable-next-line no-await-in-loop -- one user follows another.
    const { handle } = await open(connection);
    const ask = (request: object) => impl.objects.tree(handle, request, context());
    // oxlint-disable-next-line no-await-in-loop -- one user follows another.
    await check(
      `the tree of ${user} lists each kind as counted, and each source is read or told as not shown`,
      async () => {
        const { containers } = await ask({ action: "containers" });
        if (!containers.some((each: Loose) => each.name === input.owner)) throw new Error("no owner");
        const { counts } = await ask({ action: "count", container });
        const told: Record<string, number> = {};
        const hidden: string[] = [];
        for (const [kind, { count }] of Object.entries<Loose>(note(counts))) {
          // oxlint-disable-next-line no-await-in-loop -- one kind follows another.
          const { objects } = await ask({ action: "list", container, kind });
          equal([kind, objects.length], [kind, count]);
          told[kind] = count;
          for (const { path, name } of note(objects)) {
            // oxlint-disable-next-line no-await-in-loop -- one object follows another.
            const { parts } = note(await impl.objects.source(handle, { path, kind }, context()));
            if (typeof parts[0].text !== "string") hidden.push(`${kind} ${name}`);
            // oxlint-disable-next-line no-await-in-loop -- one object follows another.
            await ask({ action: "describe", path, kind });
          }
        }
        if (user === "dba") equal(hidden, []);
        return `${JSON.stringify(told)}${hidden.length === 0 ? "" : `, not shown: ${hidden.join(", ")}`}`;
      },
    );
    // oxlint-disable-next-line no-await-in-loop -- one user follows another.
    await close(handle);
  }
}

/** What an object has to be dropped with before its source is run again, where that does not replace it. */
const AGAIN: readonly (readonly [string, readonly string[], string | undefined])[] = [
  ["view", ["v_big"], undefined],
  ["synonym", ["syn"], undefined],
  ["function", ["f_java"], undefined],
  ["procedure", ["p_java"], undefined],
  ["serial", ["s_no"], "DROP SERIAL s_no"],
  ["trigger", ["customer", "t_ins"], "DROP TRIGGER t_ins"],
];

async function sources(handle: Loose): Promise<void> {
  // The body of a trigger is shown to a member of DBA only, and its owner is the one who runs the rest.
  const text = async (kind: string, path: readonly string[]): Promise<string> => {
    const request = { path: [input.owner, ...path], kind };
    const { text: found } = (await impl.objects.source(observer, request, context())).parts[0];
    if (typeof found !== "string") throw new Error(`the source of ${kind} ${path.join(".")} is not shown`);
    return found;
  };
  await check("the source of each kind runs again and makes the same object", async () => {
    for (const [kind, path, drop] of AGAIN) {
      // oxlint-disable-next-line no-await-in-loop -- one object follows another.
      const before = await text(kind, path);
      // oxlint-disable-next-line no-await-in-loop -- one object follows another.
      if (drop !== undefined) await start(handle, drop);
      // oxlint-disable-next-line no-await-in-loop -- one object follows another.
      await start(handle, before);
      // oxlint-disable-next-line no-await-in-loop -- one object follows another.
      equal([kind, await text(kind, path)], [kind, before]);
    }
  });
}

async function panels(): Promise<void> {
  const ask = (handle: Loose, request: object) => impl.monitoring.panel(handle, request, context());
  await check("the panels show a member of DBA sizes, connections and who is at work", async () => {
    const health = note(await impl.health(observer, context()));
    const { overview } = note(await ask(observer, { panel: "overview" }));
    const { tables } = note(await ask(observer, { panel: "tables", schema: input.owner }));
    equal([health.activeConnections > 0, overview.databaseSizeBytes > 1_000_000], [true, true]);
    equal(tables.find((each: Loose) => each.tableName === "big")?.rowCount > 0, true);
    const { handle } = await open();
    const running = refusal(start(handle, SLOW, { runId: "slow" }));
    await atWork();
    await pause(200);
    const { activeSessions } = note(await ask(observer, { panel: "activeSessions", limit: 100 }));
    const mine = activeSessions.filter((each: Loose) => each.user === "SHOP" && each.activity === "active");
    await cancel(handle, "slow");
    await running;
    await close(handle);
    equal([mine.length, mine[0]?.durationMs > 0, mine[0]?.durationMs < 60_000], [1, true, true]);
    return `${health.databaseSize}, ${health.activeConnections} connections`;
  });
  await check("the panels tell another user what is not known", async () => {
    const { handle } = await open(clerk);
    const health = note(await impl.health(handle, context()));
    equal([health.activeConnections, health.databaseSize], [undefined, "N/A"]);
    const message = await refusal(ask(handle, { panel: "activeSessions", limit: 10 }));
    await close(handle);
    return message;
  });
}

try {
  await seed();
  console.log(`-- CUBRID ${input.release} under ${runtime}`);
  await signIns();
  await encrypted();
  const { handle } = await open();
  await values(handle);
  await results(handle);
  await stops();
  await transactions(handle);
  await readOnly();
  await tree();
  await sources(handle);
  await panels();
  await close(handle);
  await check("no password is in anything the package said", async () => {
    const said = seen.join("\n");
    for (const secret of Object.values(input.passwords)) equal(said.includes(secret), false);
    return `${seen.length} answers`;
  });
} finally {
  await close(observer);
}
console.log(`-- ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
