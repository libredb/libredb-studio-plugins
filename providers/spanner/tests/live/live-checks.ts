/**
 * The live check's own checks: the package's built bundle against Google's emulator, run once under Bun and once under
 * Node.js, in both dialects. What a statement changed is counted by asking the emulator again, and what is left of the
 * connection by asking it for its sessions. It prints one line for each check and exits with 1 when one failed.
 *
 * Its input is one line of JSON (live-run.ts writes it) with the bundle's path, the fields of the connection, the
 * two databases and the emulator's two ports.
 */
import { createConnection, createServer } from "node:net";
import {
  type Engine,
  impl,
  context,
  input,
  type Loose,
  open,
  pause,
  type Ran,
  refusal,
  run,
  runtime,
  scriptGone,
  slowCount,
} from "./console";

const ORDERS = ["cancel", "signal", "cancel then signal", "signal then cancel"] as const;
const TIMES = 20;
const WAY_MS = 20;
const LONG_MS = 65_000;
let [passed, failed] = [0, 0];

async function check(what: string, work: () => Promise<unknown>, expected: unknown): Promise<void> {
  let got: unknown;
  try {
    got = await work();
  } catch (error) {
    got = `threw ${(error as Error).message}`;
  }
  const holds = JSON.stringify(got) === JSON.stringify(expected);
  if (holds) passed += 1;
  else failed += 1;
  console.log(`${holds ? "ok  " : "FAIL"} ${what}${holds ? "" : `: got ${JSON.stringify(got)?.slice(0, 1_500)}`}`);
}

/** A relay on this machine to `port` that holds each piece for `WAY_MS` in each direction. */
async function relayTo(port: number): Promise<{ readonly port: number; close(): void }> {
  const sockets = new Set<Loose>();
  const server = createServer((near) => {
    const far = createConnection({ host: "127.0.0.1", port });
    for (const [from, to] of [
      [near, far],
      [far, near],
    ] as const) {
      sockets.add(from);
      from.setNoDelay(true);
      from.on("data", (piece) => void setTimeout(() => to.writable && to.write(piece), WAY_MS));
      from.on("close", () => {
        sockets.delete(from);
        setTimeout(() => to.destroy(), WAY_MS);
      });
      from.on("error", () => undefined);
    }
  });
  await new Promise<void>((resolve) => void server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as { port: number }).port,
    close: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

/** The sessions the emulator holds of a database, asked for beside the package. */
async function sessionsOf(engine: Engine): Promise<number> {
  const { project, instance } = input.connection;
  const path = `projects/${project}/instances/${instance}/databases/${input.databases[engine]}/sessions`;
  const response = await fetch(`http://127.0.0.1:${input.rest}/v1/${path}`);
  const { sessions = [] } = (await response.json()) as { sessions?: unknown[] };
  return sessions.length;
}

const VALUES: Readonly<Record<Engine, readonly (readonly [string, unknown])[]>> = {
  spanner: [
    ["9223372036854775807", "9223372036854775807n"],
    ["-9007199254740991", -9_007_199_254_740_991],
    ["NUMERIC '99999999999999999999999999999.999999999'", "99999999999999999999999999999.999999999"],
    ["CAST('NaN' AS FLOAT64)", "NaN"],
    ["CAST('-inf' AS FLOAT64)", "-Infinity"],
    ["0.1", 0.1],
    ["TRUE", true],
    ["b'\\x00\\xff'", { 0: 0, 1: 255 }],
    ["DATE '2026-01-01'", "2026-01-01"],
    ["TIMESTAMP '2026-01-01T00:00:00.123456789Z'", "2026-01-01T00:00:00.123456789Z"],
    ["INTERVAL 1 DAY", "P1D"],
    ["JSON '{\"x\":9007199254740993}'", '{"x":9007199254740993}'],
    ["[1, NULL, 3]", [1, null, 3]],
    ["ARRAY(SELECT AS STRUCT 1 AS a, 'x' AS b)", [{ a: 1, b: "x" }]],
    ["CAST(NULL AS STRING)", null],
    ["''", ""],
  ],
  spannerpg: [
    ["9223372036854775807", "9223372036854775807n"],
    ["'1.10'::numeric", "1.10"],
    ["'NaN'::float8", "NaN"],
    ["0.1::float8", 0.1],
    ["true", true],
    ["'\\x00ff'::bytea", { 0: 0, 1: 255 }],
    ["'2026-01-01'::date", "2026-01-01"],
    ["'2026-01-01T00:00:00.123456Z'::timestamptz", "2026-01-01T00:00:00.123456Z"],
    ["'{\"x\":1}'::jsonb", '{"x": 1}'],
    ["ARRAY[1, NULL, 3]", [1, null, 3]],
    ["NULL::text", null],
  ],
};

const TEXTS = {
  spanner: {
    read: "SELECT s.SingerId, s.Name FROM Singers AS s ORDER BY s.SingerId",
    make: "CREATE TABLE LiveCounts (Id INT64 NOT NULL, N INT64 NOT NULL, Note STRING(MAX)) PRIMARY KEY (Id)",
    returned: "THEN RETURN Id, N",
    containers: [],
    tables: ["Albums", "LiveCounts", "Pairs", "Refs", "Singers", "sales.Orders"],
    refs: ["Refs"],
    pairs: ["X Pairs.B", "Y Pairs.A"],
    wrong: "This database has the GoogleSQL dialect.",
    sources: ["table Albums", "view Names", "property-graph G", "change-stream AllChanges", "sequence Seq", "model M"],
  },
  spannerpg: {
    read: "SELECT id, name FROM singers ORDER BY id",
    make: "CREATE TABLE LiveCounts (Id bigint PRIMARY KEY, N bigint NOT NULL, Note text)",
    returned: "RETURNING Id, N",
    containers: ["public", "sales"],
    tables: ["albums", "livecounts", "pairs", "refs", "singers"],
    refs: ["public", "refs"],
    pairs: ["x public.pairs.b", "y public.pairs.a"],
    wrong: "This database has the PostgreSQL dialect.",
    sources: ["table albums", "view names", "change-stream all_changes", "sequence seq"],
  },
} as const;

/** What the emulator holds in the row the stops write to. */
const countOf = async (handle: Loose): Promise<unknown> =>
  (await run(handle, "SELECT N FROM LiveCounts WHERE Id = 1")).rows[0]?.[0];

interface Stopped {
  readonly told: string;
  readonly warnings: readonly string[];
  readonly answered: boolean;
}

/** Starts `statement`, stops it after `wait` in `order` and answers what was told once everybody has an answer. */
async function stopped(handle: Loose, statement: string, order: string, wait: number): Promise<Stopped> {
  const caller = new AbortController();
  const answer = run(handle, statement, { runId: "stop", signal: caller.signal }).then(
    ({ warnings }: Ran): Stopped => ({ told: "", warnings, answered: true }),
    (error: Error): Stopped => ({ told: error.message, warnings: [], answered: false }),
  );
  await pause(wait);
  const steps = order.split(" then ").map(async (step) => {
    if (step === "cancel") await impl.console.cancel(handle, { runId: "stop" }, context());
    else caller.abort();
  });
  await Promise.all(steps);
  return answer;
}

/** Stops a write twenty times in each order at moments spread over its life, and holds each answer to the row. */
async function stopsOfWrites(engine: Engine, handle: Loose): Promise<unknown> {
  const wrong: unknown[] = [];
  const seen = { made: 0, not: 0, unknown: 0 };
  let held = Number(await countOf(handle));
  for (const order of ORDERS) {
    for (let nth = 0; nth < TIMES; nth += 1) {
      const text = `UPDATE LiveCounts SET N = N + 1 + ${slowCount(engine, 200)} WHERE Id = 1`;
      // oxlint-disable-next-line no-await-in-loop -- one stop after the other, since each is counted by the row.
      const { told, warnings, answered } = await stopped(handle, text, order, nth * 20);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const now = Number(await countOf(handle));
      const isMade = now === held + 1;
      const isOpen = /may have been made/.test(told);
      if (isOpen) seen.unknown += 1;
      else if (isMade) seen.made += 1;
      else seen.not += 1;
      if (!isMade && now !== held) wrong.push([order, nth, "the row changed by more than one"]);
      if (!isOpen && answered !== isMade) wrong.push([order, nth, told, warnings, isMade]);
      held = now;
    }
  }
  console.log(
    `     stops of a write: ${seen.made} made and told so, ${seen.not} not made and told so, ${seen.unknown} told as not known`,
  );
  return wrong;
}

/** The same for a change of the schema: what was told as cancelled is not there, and what was made is. */
async function stopsOfChanges(engine: Engine, handle: Loose): Promise<unknown> {
  const wrong: unknown[] = [];
  const seen = { made: 0, not: 0, open: 0 };
  const catalog = engine === "spanner" ? "INFORMATION_SCHEMA.COLUMNS" : "information_schema.columns";
  for (const order of ORDERS) {
    for (let nth = 0; nth < TIMES; nth += 1) {
      const column = `C${ORDERS.indexOf(order)}_${nth}`;
      const type = engine === "spanner" ? "INT64" : "bigint";
      // oxlint-disable-next-line no-await-in-loop -- one stop after the other, since each is looked up in the schema.
      const { told, answered } = await stopped(
        handle,
        `ALTER TABLE LiveCounts ADD COLUMN ${column} ${type}`,
        order,
        nth * 8,
      );
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const there = await run(
        handle,
        `SELECT COUNT(*) FROM ${catalog} WHERE LOWER(column_name) = '${column.toLowerCase()}'`,
      );
      const isMade = there.rows[0]?.[0] === 1;
      const isOpen = /has not confirmed|goes on|may go on|before you run it again/.test(told);
      if (isOpen) seen.open += 1;
      else if (isMade) seen.made += 1;
      else seen.not += 1;
      if (!isOpen && answered !== isMade) wrong.push([order, nth, told, isMade]);
    }
  }
  console.log(
    `     stops of a change: ${seen.made} made and told so, ${seen.not} not made and told so, ${seen.open} told as not known`,
  );
  return wrong;
}

async function on(engine: Engine): Promise<void> {
  const T = TEXTS[engine];
  const relay = await relayTo(input.grpc);
  const other = engine === "spanner" ? "spannerpg" : "spanner";
  const at = { port: input.grpc };
  await check(
    `${engine}: the other type on this database is refused by name`,
    async () => (await refusal(open(other, { ...at, database: input.databases[engine] }))).slice(0, T.wrong.length),
    T.wrong,
  );
  await check(
    `${engine}: a database that is not there is named`,
    () => refusal(open(engine, { ...at, database: "nowhere" })),
    "There is no such database in this instance: nowhere.",
  );
  const handle = await open(engine, at);
  const tree = (request: object) => impl.objects.tree(handle, request, context());
  const container = engine === "spanner" ? [] : ["public"];

  await check(
    `${engine}: Test Connection`,
    async () => (await impl.testConnection.check(handle, context())).cautions.map(({ id }: Loose) => id),
    ["emulator"],
  );
  await check(`${engine}: health`, async () => (await impl.health(handle, context())).description, "Spanner emulator");
  await check(`${engine}: a change of the schema is waited for`, async () => (await run(handle, T.make)).rows, []);
  await check(
    `${engine}: the schemas`,
    async () => (await tree({ action: "containers" })).containers.map(({ name }: Loose) => name),
    T.containers,
  );
  await check(
    `${engine}: the tables`,
    async () => (await tree({ action: "list", container, kind: "table" })).objects.map(({ name }: Loose) => name),
    T.tables,
  );
  await check(
    `${engine}: a foreign key of two columns in its order`,
    async () =>
      (await tree({ action: "describe", path: T.refs, kind: "table" })).detail.foreignKeys.map(
        ({ columnName, referencedTable, referencedColumn }: Loose) =>
          `${columnName} ${referencedTable}.${referencedColumn}`,
      ),
    T.pairs,
  );
  for (const each of T.sources) {
    const [kind, name] = each.split(" ") as [string, string];
    // oxlint-disable-next-line no-await-in-loop -- one after the other, in the order they are shown.
    await check(
      `${engine}: the source of ${name}`,
      async () => {
        const { parts } = await impl.objects.source(handle, { path: [...container, name], kind }, context());
        return new RegExp(`^CREATE [A-Z ]+${name}\\b`).test(parts[0].text ?? parts[0].unavailable);
      },
      true,
    );
  }

  await check(
    `${engine}: each type of value`,
    async () =>
      (await run(handle, `SELECT ${VALUES[engine].map(([text], nth) => `${text} AS c${nth}`).join(", ")}`)).rows[0],
    VALUES[engine].map(([, value]) => value),
  );
  await check(
    `${engine}: a text of 2.6 million characters is read whole`,
    async () => {
      const [text] = (
        await run(handle, "SELECT CONCAT(REPEAT('x', 900000), REPEAT('y', 900000), REPEAT('z', 800000)) AS t")
      ).rows[0] as [string];
      return [text.length, text === `${"x".repeat(900_000)}${"y".repeat(900_000)}${"z".repeat(800_000)}`];
    },
    [2_600_000, true],
  );

  const rows = Array.from({ length: 1_200 }, (_, nth) => `(${nth + 1}, 0, 'n${nth + 1}')`).join(", ");
  await check(
    `${engine}: 1,200 rows are written`,
    async () => (await run(handle, `INSERT INTO LiveCounts (Id, N, Note) VALUES ${rows}`)).rowCount,
    1_200,
  );
  await check(
    `${engine}: a page and the next ones, as Studio writes them into the statement`,
    async () => {
      const pages = [];
      for (const offset of [0, 500, 1_000]) {
        // oxlint-disable-next-line no-await-in-loop -- one page after the other.
        const { rows: page } = await run(handle, `SELECT Id FROM LiveCounts ORDER BY Id LIMIT 500 OFFSET ${offset}`);
        pages.push([page.length, page[0]?.[0]]);
      }
      return pages;
    },
    [
      [500, 1],
      [500, 501],
      [200, 1_001],
    ],
  );
  await check(
    `${engine}: a write that returns rows`,
    async () => (await run(handle, `UPDATE LiveCounts SET N = 5 WHERE Id = 1 ${T.returned}`)).rows,
    [[1, 5]],
  );
  await check(
    `${engine}: two writes at once are both made`,
    async () => {
      const text = "UPDATE LiveCounts SET N = N + 1 WHERE Id = 1";
      await Promise.all([run(handle, text), run(handle, text)]);
      return countOf(handle);
    },
    7,
  );
  await check(
    `${engine}: a write that fails writes nothing`,
    async () => {
      const told = await refusal(run(handle, "INSERT INTO LiveCounts (Id, N) VALUES (5000, 0), (1, 0)"));
      return [
        /Nothing was written/.test(told),
        (await run(handle, "SELECT COUNT(*) FROM LiveCounts WHERE Id = 5000")).rows[0],
      ];
    },
    [true, [0]],
  );
  await check(
    `${engine}: a second statement is refused`,
    async () => /one statement/i.test(await refusal(run(handle, "SELECT 1; SELECT 2"))),
    true,
  );
  await check(
    `${engine}: a statement with a fault is told by the emulator`,
    async () => /nope/.test(await refusal(run(handle, "SELECT nope FROM LiveCounts"))),
    true,
  );

  const reader = await open(engine, at, true);
  await check(
    `${engine}: a read-only connection refuses each way to write, and reads`,
    async () => {
      const texts = [
        "DELETE FROM LiveCounts WHERE true",
        "DROP TABLE LiveCounts",
        "CALL cancel_query('1')",
        "UPDATE LiveCounts SET N = 0 WHERE true",
      ];
      const told = [];
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      for (const text of texts) told.push(/read-only/i.test(await refusal(run(reader, text))));
      return [told, await countOf(reader), (await run(reader, "SELECT COUNT(*) FROM LiveCounts")).rows[0]];
    },
    [[true, true, true, true], 7, [1_200]],
  );
  await impl.close(reader, context());
  await impl.close(handle, context());
  await check(`${engine}: no session is left behind a close`, () => sessionsOf(engine), 0);

  const far = await open(engine, { port: relay.port });
  await check(
    `${engine}: ${ORDERS.length * TIMES} stops of a write, each told as the row says`,
    () => stopsOfWrites(engine, far),
    [],
  );
  await check(
    `${engine}: ${ORDERS.length * TIMES} stops of a change of the schema, each told as the schema says`,
    () => stopsOfChanges(engine, far),
    [],
  );
  await check(
    `${engine}: ${ORDERS.length * TIMES} stops of a query, each told at once`,
    async () => {
      const wrong: unknown[] = [];
      for (const order of ORDERS) {
        for (let nth = 0; nth < TIMES; nth += 1) {
          const started = Date.now();
          // oxlint-disable-next-line no-await-in-loop -- one stop after the other.
          const { told, answered } = await stopped(far, `SELECT ${slowCount(engine, 100)} AS n`, order, nth * 10);
          if (!answered && !/cancelled|ended/.test(told)) wrong.push([order, nth, told]);
          if (Date.now() - started > 5_000) wrong.push([order, nth, "slow"]);
        }
      }
      return wrong;
    },
    [],
  );
  await impl.close(far, context());
  await check(`${engine}: no session is left behind the stops`, () => sessionsOf(engine), 0);
  relay.close();
}

async function longSilence(): Promise<void> {
  const handle = await open("spanner", { port: input.grpc });
  const started = Date.now();
  // The emulator holds the pairs of a scan in memory, so two scans of this size stand in for a larger one.
  const pairs = "UNNEST(GENERATE_ARRAY(1,10000)) AS a, UNNEST(GENERATE_ARRAY(1,15000)) AS b";
  const count = `(SELECT COUNT(*) FROM ${pairs} WHERE MOD(a*b,7)=3)`;
  await check(
    "a statement that is silent for more than a minute is answered",
    async () => (await run(handle, `SELECT ${count} + ${count} AS n`, { ms: 300_000 })).rows,
    [[36_739_592]],
  );
  const took = Date.now() - started;
  console.log(`     it took ${Math.round(took / 1_000)} s${took < LONG_MS ? ", less than was meant" : ""}`);
  await impl.close(handle, context());
}

// The emulator goes with the script, and nothing else is left behind.
scriptGone.addEventListener("abort", () => process.exit(1));
console.log(`\n${runtime}`);
await on("spanner");
await on("spannerpg");
await longSilence();
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
