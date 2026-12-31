/**
 * Live Oracle check: a large result is read as Studio asks for it, and its connection is as good as before after every
 * way it can end.
 *
 * The package's tests answer from a fake driver, which fetches as it was written to. This script drives the same calls,
 * the package's served record and the SDK's own pump, through the real driver against a real Oracle. What it alone can
 * show: that the server cuts a value at the bound the driver states and the driver says so (`maxLongSize`, which
 * patches/oracledb@26.2.0.patch adds), also where the server itself does not; that a break which comes late fails no
 * later statement; and that the process never holds the result.
 *
 * It is NOT in `bun scripts/run-tests.ts`: the runner excludes `tests/live/` by name (`EXCLUDED` in
 * `scripts/runner/discover.ts`).
 * CI runs it in the "Oracle live checks" job of .github/workflows/live-checks.yml, under Bun and then under Node
 * through `bun build --target=node`, there with an old space of 96 MiB, which the large results held at once do not fit.
 * It needs Docker and nothing else, from providers/oracle:
 *
 *   bun run live:large-result
 *
 * The container publishes on a loopback port Docker picks and its name carries a per-run suffix.
 * `LIBREDB_LIVE_ORACLE_CONTAINER_PREFIX` replaces the name's prefix for a local run. The password is drawn for each run.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  BATCH_MAX_BYTES,
  type CallContext,
  defineProvider,
  encodedRowBytes,
  envReader,
  type ExecuteAnswer,
  type ExecuteRequest,
  type Page,
  PAGE_MAX_BYTES,
  pumpPage,
  type ResultSource,
} from "@libredb/provider-sdk/calls";
import type { EnvDeclaration } from "@libredb/provider-sdk/manifest";
import { serve } from "@libredb/provider-sdk/testing";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { ORACLE_FUNCTIONS } from "../../src/overlay";
import { oracleProviderImpl } from "../../src/provider";
import { openContext } from "../helpers/open-context";

/** `gvenzl/oracle-free:slim` at 23.26.4. */
const IMAGE = "gvenzl/oracle-free@sha256:48a3d9db7fa7c2a2fdbdf5fff7502c93e807349a2d625718fe61668cc3daa844";
const CONTAINER = `${process.env.LIBREDB_LIVE_ORACLE_CONTAINER_PREFIX ?? "libredb-live-large-result-oracle"}-${randomBytes(4).toString("hex")}`;
/** A password begins with a letter here, and holds none Oracle would have quoted. */
const secret = `A${randomBytes(12).toString("hex")}`;
const SERVICE = "FREEPDB1";

const ROWS = 500_000;
const MIB = 1024 * 1024;
/**
 * `big` is 100 MB of text; `docs` holds 200 texts of 30,000 letters and behind them 30 of 3,000,000; `wide` one text
 * each of 32 MiB, of one byte more, and of 18,000,000 letters of two bytes, which is past 32 MiB in bytes alone.
 */
const SEED = `WHENEVER SQLERROR EXIT FAILURE
ALTER SESSION SET CONTAINER = ${SERVICE};
CREATE TABLE system.numbers TABLESPACE users AS SELECT LEVEL id FROM dual CONNECT BY LEVEL <= 1000;
CREATE TABLE system.big (id NUMBER NOT NULL, body VARCHAR2(200) NOT NULL) TABLESPACE users NOLOGGING;
INSERT /*+ APPEND */ INTO system.big
  SELECT (a.id - 1) * 1000 + b.id - 1, RPAD('x', 200, 'x') FROM system.numbers a CROSS JOIN system.numbers b
  WHERE a.id <= ${ROWS / 1000};
COMMIT;
CREATE TABLE system.docs (id NUMBER, doc CLOB) TABLESPACE users;
CREATE TABLE system.wide (name VARCHAR2(20), doc CLOB, national NCLOB, bytes BLOB) TABLESPACE users;
CREATE TABLE system.notes (id NUMBER, note LONG) TABLESPACE users;
CREATE TABLE system.spent (id NUMBER) TABLESPACE users;
DECLARE
  part CONSTANT VARCHAR2(32000) := RPAD('x', 30000, 'x');
  c CLOB;
  b BLOB;
  FUNCTION text(unit VARCHAR2, letters PLS_INTEGER) RETURN CLOB IS
    chunk CONSTANT VARCHAR2(32767) := RPAD(unit, 8000, unit);
    million CLOB;
    t CLOB;
  BEGIN
    DBMS_LOB.CREATETEMPORARY(million, TRUE);
    DBMS_LOB.CREATETEMPORARY(t, TRUE);
    FOR i IN 1..128 LOOP DBMS_LOB.WRITEAPPEND(million, 8000, chunk); END LOOP;
    WHILE DBMS_LOB.GETLENGTH(t) < letters LOOP
      DBMS_LOB.COPY(t, million, LEAST(1024000, letters - DBMS_LOB.GETLENGTH(t)), DBMS_LOB.GETLENGTH(t) + 1);
    END LOOP;
    RETURN t;
  END;
BEGIN
  FOR i IN 1..200 LOOP INSERT INTO system.docs VALUES (i, part); END LOOP;
  c := text('y', 3000000);
  FOR i IN 201..230 LOOP INSERT INTO system.docs VALUES (i, c); END LOOP;
  c := text('x', ${32 * MIB});
  INSERT INTO system.wide (name, doc) VALUES ('fits', c);
  c := text('x', ${32 * MIB + 1});
  INSERT INTO system.wide (name, doc) VALUES ('past', c);
  c := text(UNISTR('\\011F'), 18000000);
  INSERT INTO system.wide (name, doc) VALUES ('two bytes', c);
  INSERT INTO system.wide (name, national) SELECT 'national', TO_NCLOB(doc) FROM system.wide WHERE name = 'two bytes';
  DBMS_LOB.CREATETEMPORARY(b, TRUE);
  FOR i IN 1..1100 LOOP DBMS_LOB.WRITEAPPEND(b, 32000, UTL_RAW.CAST_TO_RAW(RPAD('z', 32000, 'z'))); END LOOP;
  INSERT INTO system.wide (name, bytes) VALUES ('bytes', b);
  INSERT INTO system.notes VALUES (1, part);
  INSERT INTO system.notes VALUES (2, NULL);
  COMMIT;
END;
/
EXIT
`;
/** The most this process may grow over its start: a page of 32 MiB twice over, and what the runtime takes beside it. */
const GROWTH_MAX_MIB = 500;

function docker(args: string[], input = ""): string {
  // The password goes by the environment, never on a command line.
  const env = { ...process.env, ORACLE_PASSWORD: secret };
  return execFileSync("docker", args, { encoding: "utf8", input, env, stdio: ["pipe", "pipe", "pipe"] });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The host port Docker published for the container's 1521, from `docker port`'s `127.0.0.1:49153`. */
function publishedPort(): number {
  const binding = docker(["port", CONTAINER, "1521/tcp"]).trim().split("\n")[0] ?? "";
  const port = Number(binding.slice(binding.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Docker published no port for ${CONTAINER}: "${binding}"`);
  return port;
}

async function startServer(): Promise<number> {
  const limits = ["--memory", "2g", "--cpus", "1"];
  docker(["run", "-d", "--name", CONTAINER, ...limits, "-e", "ORACLE_PASSWORD", "-p", "127.0.0.1::1521", IMAGE]);
  for (let i = 0; i < 300; i++) {
    if (docker(["logs", CONTAINER]).includes("DATABASE IS READY TO USE!")) {
      docker(["exec", "-i", CONTAINER, "sqlplus", "-S", "/", "as", "sysdba"], SEED);
      return publishedPort();
    }
    // oxlint-disable-next-line no-await-in-loop -- the server is polled until it is ready.
    await sleep(1000);
  }
  throw new Error("the live Oracle container did not become ready");
}

function callContext(): CallContext {
  return {
    deadline: Date.now() + 60_000,
    signal: AbortSignal.timeout(60_000),
    env: envReader(manifest.runtime.env as readonly EnvDeclaration[], () => undefined),
  };
}

/** Fails the check unless `seen` and `expected` are the same JSON. */
function same(what: string, seen: unknown, expected: unknown): void {
  const [got, wanted] = [JSON.stringify(seen), JSON.stringify(expected)];
  if (got !== wanted) throw new Error(`${what}: ${got}, not ${wanted}`);
}

/** One page of `source`, at most `maxRows` rows of it, and its close. */
const pageOf = (answer: ExecuteAnswer, maxRows = Number.MAX_SAFE_INTEGER): Promise<Page> =>
  pumpPage(
    answer.results[0] as ResultSource,
    { maxRows, maxBytes: PAGE_MAX_BYTES, batchMaxBytes: BATCH_MAX_BYTES },
    callContext(),
  );

const PULL = { maxRows: 5_000, maxBytes: BATCH_MAX_BYTES, measure: encodedRowBytes, readsNextRowBytes: true } as const;

/**
 * Has every row of `answer` seen by `see`, one after the other, and answers what its close said. No async function reads
 * the rows: Node keeps the last ones of one that waits for the next.
 */
async function readAll(answer: ExecuteAnswer, see: (row: readonly unknown[]) => void) {
  const source = answer.results[0] as ResultSource;
  const next = () =>
    source.next(PULL).then(({ rows, done }) => {
      for (const row of rows) see(row);
      return done;
    });
  // oxlint-disable-next-line no-await-in-loop -- one batch after the other, as a host pulls.
  while (!(await next()));
  return source.close();
}

/** The message `call` failed with. */
async function failureOf(call: () => Promise<unknown>): Promise<string> {
  try {
    await call();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("the call did not fail");
}

/** A session of the served record over at most `max` connections, with the calls the cases make. */
async function openSession(port: number, max: number) {
  const provider = serve(defineProvider(manifest, oracleProviderImpl(), ORACLE_FUNCTIONS));
  const connection = { host: "127.0.0.1", port, user: "system", password: secret, serviceName: SERVICE };
  const pool = { min: 0, max, idleTimeout: 30_000, acquireTimeout: 10_000 };
  const { handle } = await provider.open(openContext(connection, { pool }));
  const { console: calls } = provider;
  const execute = (statement: string, request: Partial<ExecuteRequest> = {}): Promise<ExecuteAnswer> =>
    calls.execute(handle, { statement, page: { unlimited: true }, ...request }, callContext());
  const oneValue = async (statement: string, request: Partial<ExecuteRequest> = {}) =>
    (await pageOf(await execute(statement, request))).rows[0]?.[0];
  const act = (action: "begin" | "commit" | "rollback") => calls.transaction!(handle, { action }, callContext());
  const cancel = (runId: string) => calls.cancel!(handle, { runId }, callContext());
  const close = () => provider.close(handle, callContext());
  return { provider, handle, execute, oneValue, act, cancel, close };
}

/** One value of each type the package reads, and what it is read as. */
const TYPES: readonly [expression: string, value: unknown][] = [
  ["CAST(UNISTR('a\\011F') AS VARCHAR2(20))", "ağ"],
  ["CAST(UNISTR('a\\011F') AS NVARCHAR2(20))", "ağ"],
  ["CAST('x' AS CHAR(3))", "x  "],
  ["1.5", 1.5],
  ["CAST(1.5 AS BINARY_FLOAT)", 1.5],
  ["CAST(1.1 AS BINARY_DOUBLE)", 1.1],
  ["DATE '2026-01-02'", "2026-01-02 00:00:00"],
  ["TIMESTAMP '2026-01-02 03:04:05.678'", "2026-01-02 03:04:05.678"],
  ["TIMESTAMP '2026-01-02 03:04:05.678 +02:00'", "2026-01-02T01:04:05.678Z"],
  ["INTERVAL '3-7' YEAR TO MONTH", "+03-07"],
  ["INTERVAL '-5 6:7:8.9' DAY TO SECOND", "-05 06:07:08.9"],
  ["HEXTORAW('00ff')", { type: "Buffer", data: [0, 255] }],
  ["TRUE", true],
  ["CAST(NULL AS NUMBER)", null],
  ["TO_VECTOR('[1,2.5]', 2, FLOAT32)", [1, 2.5]],
];
/** The types whose columns do not say how large a value can be. */
const OPEN_TYPES: readonly [expression: string, value: unknown][] = [
  ["TO_CLOB(UNISTR('a\\011F'))", "ağ"],
  ["TO_NCLOB(UNISTR('a\\011F'))", "ağ"],
  ["TO_BLOB(HEXTORAW('00ff'))", { type: "Buffer", data: [0, 255] }],
  ["TO_CLOB(NULL)", null],
  [`JSON('{"a":1,"1000":[1,2.5,null,"x"]}')`, { "1000": [1, 2.5, null, "x"], a: 1 }],
  ["TO_VECTOR('[1,2.5]')", [1, 2.5]],
  ["XMLTYPE('<a>b</a>')", "<a>b</a>"],
];

/** Every value of `types` in `rows` rows, checked, and how the answer came. */
async function readTypes(
  execute: (statement: string) => Promise<ExecuteAnswer>,
  types: readonly [string, unknown][],
  rows: number,
): Promise<"whole" | "in parts"> {
  const columns = types.map(([expression], place) => `${expression} AS c${place}`).join(", ");
  const answer = await execute(
    `SELECT ${columns} FROM system.numbers a CROSS JOIN system.numbers b FETCH FIRST ${rows} ROWS ONLY`,
  );
  const wanted = JSON.stringify(types.map(([, value]) => value));
  let seen = 0;
  await readAll(answer, (row) => {
    seen += 1;
    const bytes = row.map((value) => (value instanceof Uint8Array ? Buffer.from(value) : value));
    if (JSON.stringify(bytes) !== wanted) throw new Error(`row ${seen}: ${JSON.stringify(bytes)}, not ${wanted}`);
  });
  same("the rows", seen, rows);
  return answer.results[0]?.rowCount === undefined ? "in parts" : "whole";
}

const TOO_LARGE = "One row of the result takes more than 32 MiB";
/** The moments, in milliseconds after a statement began, at which one is cancelled. */
const CANCELS = Array.from({ length: 40 }, (_, round) => round * 7);

async function checks(port: number): Promise<void> {
  const { provider, handle, execute, oneValue, close } = await openSession(port, 12);
  const one = await openSession(port, 1);
  /** The server's session the next statement of `one` runs on, which is another once its connection was dropped. */
  const session = () => one.oneValue("SELECT SYS_CONTEXT('USERENV', 'SID') FROM dual");
  const first = await session();

  // From where each case began: what the one before left belongs to that one.
  let atStart = process.memoryUsage.rss();
  /** The most this process grew since the case began, in MiB. */
  let growth = 0;
  const watch = setInterval(() => {
    growth = Math.max(growth, Math.round((process.memoryUsage.rss() - atStart) / MIB));
  }, 20);

  const cases: [name: string, run: () => Promise<unknown>, growthMax?: number][] = [
    [
      "a large result is read to its end, every row once and in order",
      async () => {
        let next = 0;
        const end = await readAll(await execute("SELECT id, body FROM system.big ORDER BY id"), ([id, body]) => {
          if (id !== next || (body as string).length !== 200) throw new Error(`row ${next} is ${String(id)}`);
          next += 1;
        });
        same("its close", end, { rowCount: ROWS });
      },
    ],
    [
      "a page of it is full at 32 MiB, and its connection answers the next statement",
      async () => {
        const page = await pageOf(await one.execute("SELECT id, body FROM system.big ORDER BY id"));
        same("the page's end", page.end, "byte-limit");
        same("its last row", page.rows.at(-1)?.[0], page.rows.length - 1);
        same("the server's session", await session(), first);
        return `${page.rows.length} rows`;
      },
    ],
    [
      "a result closed after ten rows leaves its connection to the next statement",
      async () => {
        same("the rows", (await pageOf(await one.execute("SELECT id FROM system.big"), 10)).rows.length, 10);
        same("the server's session", await session(), first);
      },
    ],
    [
      "texts of 30,000 letters, with ones of 3,000,000 behind them, come whole",
      async () => {
        const lengths = new Map<string, number>();
        await readAll(await execute("SELECT id, doc FROM system.docs ORDER BY id"), ([, doc]) => {
          const text = doc as string;
          const kind = `${text[0]}${text.at(-1)} ${text.length}`;
          lengths.set(kind, (lengths.get(kind) ?? 0) + 1);
        });
        same(
          "the texts",
          [...lengths],
          [
            ["xx 30000", 200],
            ["yy 3000000", 30],
          ],
        );
      },
    ],
    [
      "a value of 32 MiB is answered, and one past it is refused, of whichever type and letters",
      async () => {
        const read = (columns: string, name: string) =>
          one.oneValue(`SELECT ${columns} FROM system.wide WHERE name = '${name}'`);
        // Without a page, whose own bound also counts how the row is written.
        const lengths: number[] = [];
        await readAll(await one.execute("SELECT doc FROM system.wide WHERE name = 'fits'"), ([doc]) =>
          lengths.push((doc as string).length),
        );
        same("the length of the one that fits", lengths, [32 * MIB]);
        for (const [columns, name] of [
          ["doc", "past"],
          ["doc", "two bytes"],
          ["national", "national"],
          ["bytes", "bytes"],
          ["XMLTYPE('<a>' || doc || '</a>')", "past"],
          ["CURSOR(SELECT doc FROM system.wide w WHERE w.name = wide.name)", "past"],
        ] as const) {
          // The second run has the server's statement of the first one, whose bound the driver states only once.
          for (let time = 0; time < 2; time += 1) {
            // oxlint-disable-next-line no-await-in-loop -- one large value at a time.
            const message = await failureOf(() => read(columns, name));
            if (!message.startsWith(TOO_LARGE)) throw new Error(`${columns} of ${name}: ${message}`);
          }
        }
        same("the server's session", await session(), first);
      },
      // Each of them is held as the bytes that came and as the text made of them.
      2 * GROWTH_MAX_MIB,
    ],
    [
      "every type is read as in a small result, and the types that do not say their size too",
      async () => {
        same("few rows", await readTypes(execute, TYPES, 3), "whole");
        same("many rows", await readTypes(execute, TYPES, 20_000), "in parts");
        same("few open ones", await readTypes(execute, OPEN_TYPES, 3), "whole");
        same("many open ones", await readTypes(execute, OPEN_TYPES, 3_000), "in parts");
        const notes = await pageOf(await execute("SELECT note FROM system.notes ORDER BY id"));
        same(
          "a LONG",
          notes.rows.map(([note]) => (note as string | null)?.length ?? null),
          [30_000, null],
        );
      },
    ],
    [
      "columns of one name keep their values apart",
      async () => {
        const answer = await execute("SELECT 1 AS a, 2 AS a, INTERVAL '1' DAY AS a FROM dual");
        same(
          "the names",
          answer.results[0]?.columns.map(({ name }) => name),
          ["A", "A_1", "A_2"],
        );
        same("the values", (await pageOf(answer)).rows, [[1, 2, "+01 00:00:00"]]);
      },
    ],
    [
      "a cursor in each row is read to its end",
      async () => {
        let rows = 0;
        await readAll(
          await one.execute(
            "SELECT id, CURSOR(SELECT n.id AS inner_id FROM system.numbers n WHERE n.id <= numbers.id ORDER BY 1) c FROM system.numbers ORDER BY id",
          ),
          ([id, nested]) => {
            rows += 1;
            const records = nested as { INNER_ID: number }[];
            same("the rows of a cursor", [records.length, records.at(-1)], [id, { INNER_ID: id }]);
          },
        );
        same("the rows", rows, 1000);
        same("the server's session", await session(), first);
      },
    ],
    [
      `${CANCELS.length} cancels, each a little later in its result, fail no statement after them`,
      async () => {
        let cancelled = 0;
        for (const after of CANCELS) {
          // oxlint-disable no-await-in-loop -- one statement is cancelled at a time.
          const failed = (async () =>
            readAll(await one.execute("SELECT id, body FROM system.big", { runId: "run" }), () => {}))().then(
            () => "",
            (error: Error) => error.message,
          );
          await sleep(after);
          const { cancelled: told } = await one.cancel("run");
          const message = await failed;
          if (told && !/^Query was cancelled$|^ORA-01013/.test(message))
            throw new Error(`after ${after} ms: ${message}`);
          if (told) cancelled += 1;
          same(`the statement after a cancel at ${after} ms`, await one.oneValue("SELECT 7 FROM dual"), 7);
          // oxlint-enable no-await-in-loop
        }
        if (cancelled < CANCELS.length / 2) throw new Error(`only ${cancelled} met a statement`);
        same("the server's session", await session(), first);
        return `${cancelled} met their statement`;
      },
    ],
    [
      "ten results at once wait beside a read of the tree",
      async () => {
        const answers = await Promise.all(Array.from({ length: 10 }, () => execute("SELECT id, body FROM system.big")));
        const tree = await provider.objects?.tree?.(handle, { action: "containers" }, callContext());
        if (tree === undefined || !("containers" in tree) || tree.containers.length === 0) throw new Error("no tree");
        // Ten pages stand in memory together here, so each has the rows of a few parts.
        for (const page of await Promise.all(answers.map((answer) => pageOf(answer, 3_000)))) {
          same("the rows", new Set(page.rows.map(([id]) => id)).size, 3_000);
        }
      },
    ],
    [
      "a SELECT ... FOR UPDATE outside a transaction fails in Oracle's words",
      async () => {
        const message = await failureOf(async () =>
          pageOf(await one.execute("SELECT id FROM system.numbers FOR UPDATE")),
        );
        same("the words", message.split("\n")[0], "ORA-01002: fetch out of sequence");
      },
    ],
    [
      "a commit waits for the large result of its transaction, whose statements take turns with it",
      async () => {
        await one.act("begin");
        const answer = await one.execute("SELECT id FROM system.big ORDER BY id", { transaction: true });
        same(
          "a write",
          (await one.execute("INSERT INTO system.spent VALUES (1)", { transaction: true })).results[0]?.rowCount,
          1,
        );
        const committed = one.act("commit");
        const page = await pageOf(answer, 50_000);
        same("the rows", page.rows.at(-1), [49_999]);
        same("the state its close says", page.sourceEnd, { sessionState: "in-transaction" });
        same("the state after it", await committed, { sessionState: "not-in-transaction" });
        same("what it wrote", await oneValue("SELECT COUNT(*) FROM system.spent"), 1);
      },
    ],
    [
      "the end of a session ends a large result of its transaction, and rolls the transaction back",
      async () => {
        const other = await openSession(port, 1);
        await other.act("begin");
        await other.execute("INSERT INTO system.spent VALUES (2)", { transaction: true });
        const reading = failureOf(async () =>
          readAll(await other.execute("SELECT id, body FROM system.big", { transaction: true }), () => {}),
        );
        await sleep(100);
        await other.close();
        same("the read", await reading, "The connection was closed while the statement's result was being read");
        same("what it wrote", await oneValue("SELECT COUNT(*) FROM system.spent WHERE id = 2"), 0);
      },
    ],
    [
      "a session killed under a result fails its next read, and a new connection answers after it",
      async () => {
        const other = await openSession(port, 1);
        const [sid, serial] = (
          await pageOf(
            await other.execute("SELECT sid, serial# FROM v$session WHERE sid = SYS_CONTEXT('USERENV', 'SID')"),
          )
        ).rows[0] as [number, number];
        const answer = await other.execute("SELECT id, body FROM system.big");
        await execute(`ALTER SYSTEM KILL SESSION '${sid},${serial}' IMMEDIATE`);
        const message = await failureOf(() => readAll(answer, () => {}));
        same("the next statement", await other.oneValue("SELECT 7 FROM dual"), 7);
        await other.close();
        return message.split("\n")[0];
      },
    ],
  ];
  try {
    for (const [name, run, growthMax = GROWTH_MAX_MIB] of cases) {
      const started = performance.now();
      atStart = process.memoryUsage.rss();
      growth = 0;
      // oxlint-disable-next-line no-await-in-loop -- one case at a time, so the next one shows what it left.
      const said = await run();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      same(`${name}: the next statement`, await oneValue("SELECT 7 FROM dual"), 7);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const stats = await provider.monitoring?.poolStats?.(handle, callContext());
      same(`${name}: the connections still held`, stats === undefined ? undefined : stats.total - stats.idle, 0);
      const took = Math.round(performance.now() - started);
      console.log(`ok ${name}${said === undefined ? "" : ` (${said})`}, in ${took} ms, grown by ${growth} MiB`);
      if (growth > growthMax) throw new Error(`${name}: the process grew by over ${growthMax} MiB`);
    }
  } finally {
    clearInterval(watch);
  }
  await one.close();
  await close();
}

async function main(): Promise<void> {
  // What nobody can catch ends Node, which would leave the container behind; here it fails the check instead.
  process.on("uncaughtException", (error) => {
    console.error("uncaught", error);
    process.exitCode = 1;
  });
  try {
    const port = await startServer();
    console.log(`Oracle container ${CONTAINER} started on 127.0.0.1:${port}`);
    await checks(port);
    if (process.exitCode === 1) throw new Error("an error was thrown where nobody could catch it");
    console.log("PASS live Oracle large-result check");
  } catch (error) {
    console.error("FAIL live Oracle large-result check");
    console.error(error);
    // exitCode, not process.exit(1): exit would skip the finally below and leave the container running.
    process.exitCode = 1;
  } finally {
    try {
      docker(["rm", "-fv", CONTAINER]);
    } catch {
      // Container may not exist or may already have been removed.
    }
  }
}

await main();
// The connection of a result that a failed case left would keep the process.
if (process.exitCode === 1) process.exit();
