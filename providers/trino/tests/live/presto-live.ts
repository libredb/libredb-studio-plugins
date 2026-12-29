/**
 * Live Presto check: the served package against the releases the manifest states, 0.300 and 0.287, one after the other.
 *
 * What the coordinator stand-in of tests/integration/presto-*.test.ts answers is written down there; here a real one
 * decides: both wrong types at the open, the tree, the values, a row of very many items, a page of a million rows, the
 * plan, the panels, the edit of a view, and a read-only connection, whose refused writes are sent past the package's own
 * reader too, straight into the server's read-only transaction, with the state of the catalog read afterwards.
 *
 * It is NOT in `bun scripts/run-tests.ts`: the runner excludes `tests/live/` by name (`EXCLUDED` in
 * `scripts/runner/discover.ts`).
 * CI runs it on 0.300 in the "Trino live checks" job of .github/workflows/live-checks.yml, under Bun and then under Node
 * through `bun build --target=node`.
 * It needs Docker and nothing else, from providers/trino, on both releases or on the ones named:
 *
 *   bun run live:presto
 *   bun tests/live/presto-live.ts 0.300
 *
 * A container runs under `--cpus 2 --memory 3g`, publishes on a loopback port Docker picks, and its name carries a
 * per-run suffix. `LIBREDB_LIVE_PRESTO_CONTAINER_PREFIX` replaces the name's prefix for a local run.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  type EditApplyAnswer,
  type EditApplyRequest,
  type EditPlanAnswer,
  type ExecuteAnswer,
  type ExecuteRequest,
  type OpenPolicy,
  type OpenAnswer,
  staysTextWarning,
} from "@libredb/provider-sdk/calls";
import { openHttpTransport } from "../../src/http-transport";
import { PRESTO_DIALECT, TrinoTransportError } from "../../src/transport";
import { SQL_GRAMMARS } from "../../src/grammar";
import { planStatement, renderPlan } from "../../src/plan";
import { cancelInEveryOrder } from "../helpers/cancel-orders";
import { loopbackEgress } from "../helpers/egress";
import { cancelOnHeldLink } from "../helpers/held-link";
import { callContext, openContext, pageOf, servedRecord } from "../helpers/presto-coordinator";
import functions287 from "../fixtures/presto/0.287/functions.txt" with { type: "text" };
import functions300 from "../fixtures/presto/0.300/functions.txt" with { type: "text" };

interface Release {
  readonly image: string;
  readonly functions: string;
  /** Whether the server prints whose rights a view runs with. */
  readonly printsSecurity: boolean;
  /** Whether its memory catalog holds a materialized view. */
  readonly holdsMaterializedViews: boolean;
}

const RELEASES: Readonly<Record<string, Release>> = {
  "0.300": {
    image: "prestodb/presto@sha256:b2a7baab815d4616d4fa34942c8d107b09a2e44960a9e6990e3c1c439c384d06",
    functions: functions300,
    printsSecurity: true,
    holdsMaterializedViews: true,
  },
  "0.287": {
    image: "prestodb/presto@sha256:a982dc60daff1d667bf15f3f65ff16f171ec3f8c7f147aa806c00f054f92eede",
    functions: functions287,
    printsSecurity: false,
    holdsMaterializedViews: false,
  },
};

const CONTAINER = `${process.env.LIBREDB_LIVE_PRESTO_CONTAINER_PREFIX ?? "libredb-live-presto"}-${randomBytes(4).toString("hex")}`;

/** The image of 0.287 brings no catalog, so each release is given the same three. */
const START = `mkdir -p /opt/presto-server/etc/catalog
for name in tpch memory jmx; do echo "connector.name=$name" > /opt/presto-server/etc/catalog/$name.properties; done
exec /opt/entrypoint.sh`;

/** What a read-only connection has to refuse, and the server's read-only transaction too. */
const WRITES: readonly string[] = [
  "INSERT INTO memory.app.orders VALUES (3, 'c')",
  "UPDATE memory.app.orders SET name = 'z'",
  "DELETE FROM memory.app.orders",
  "MERGE INTO memory.app.orders t USING memory.app.orders s ON t.id = s.id WHEN MATCHED THEN UPDATE SET name = 'z'",
  "TRUNCATE TABLE memory.app.orders",
  "CREATE TABLE memory.app.made (a bigint)",
  "CREATE TABLE memory.app.made AS SELECT 1 AS a",
  "CREATE VIEW memory.app.made AS SELECT 1 AS a",
  "CREATE OR REPLACE VIEW memory.app.names AS SELECT 1 AS a",
  "CREATE MATERIALIZED VIEW memory.app.made AS SELECT id FROM memory.app.orders",
  "CREATE SCHEMA memory.made",
  "ALTER TABLE memory.app.orders RENAME TO memory.app.made",
  "ALTER TABLE memory.app.orders ADD COLUMN made bigint",
  "DROP TABLE memory.app.orders",
  "DROP VIEW memory.app.names",
  "DROP MATERIALIZED VIEW memory.app.totals",
  "DROP SCHEMA memory.app",
  "ANALYZE memory.app.orders",
  "GRANT SELECT ON memory.app.orders TO USER other",
  "CALL system.runtime.kill_query('20200101_000000_00000_aaaaa', 'x')",
  "EXPLAIN INSERT INTO memory.app.orders VALUES (3, 'c')",
  "EXPLAIN ANALYZE INSERT INTO memory.app.orders VALUES (3, 'c')",
  "EXPLAIN ANALYZE CREATE TABLE memory.app.made AS SELECT 1 AS a",
];

/** Each family of types, and what a cell of it is answered as. */
const VALUES: readonly (readonly [string, unknown])[] = [
  ["true", true],
  ["9223372036854775807", "9223372036854775807"],
  ["REAL '1.5'", 1.5],
  ["nan()", "NaN"],
  ["DECIMAL '12345678901234567890.123456789'", "12345678901234567890.123456789"],
  ["'\u0131\u015f\u0131k \u6f22\u5b57 \u{1f9ed} \"],[\\'", '\u0131\u015f\u0131k \u6f22\u5b57 \u{1f9ed} "],[\\'],
  ["X'00ff'", "AP8="],
  ["DATE '2026-12-28'", "2026-12-28"],
  ["TIMESTAMP '2026-12-28 01:02:03.456'", "2026-12-28 01:02:03.456"],
  ["INTERVAL '3' DAY", "3 00:00:00.000"],
  ["ARRAY[9007199254740993, NULL]", ["9007199254740993", null]],
  ["ARRAY[ARRAY['[1, 2]', 'a\"b']]", [["[1, 2]", 'a"b']]],
  ["MAP(ARRAY['a'], ARRAY[ARRAY[1]])", { a: [1] }],
  [
    "CAST(ROW(1, 'x', MAP(ARRAY[1], ARRAY[ROW(true)])) AS ROW(n bigint, s varchar, m map(bigint, row(b boolean))))",
    [1, "x", { "1": [true] }],
  ],
  ["JSON '{\"a\":[1]}'", '{"a":[1]}'],
  ["NULL", null],
];

const MILLION = "SELECT * FROM tpch.sf1.orders LIMIT 1000000";

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts a coordinator, and answers the host port of its 8080. It is ready later, see `opened`. */
function startPresto(image: string): number {
  const limits = ["--cpus", "2", "--memory", "3g"];
  docker([
    ...["run", "-d", "--rm", "--name", CONTAINER, ...limits, "-p", "127.0.0.1::8080"],
    ...["--entrypoint", "sh", image, "-c", START],
  ]);
  const binding = docker(["port", CONTAINER, "8080/tcp"]).trim().split("\n")[0] ?? "";
  const port = Number(binding.slice(binding.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Docker published no port for ${CONTAINER}: "${binding}"`);
  return port;
}

/** Fails the check unless `seen` and `expected` are the same JSON. */
function same(what: string, seen: unknown, expected: unknown): void {
  const [got, wanted] = [JSON.stringify(seen), JSON.stringify(expected)];
  if (got !== wanted) throw new Error(`${what}: ${got}, not ${wanted}`);
}

function holds(what: string, isTrue: boolean, seen: unknown): void {
  if (!isTrue) throw new Error(`${what}: ${JSON.stringify(seen)}`);
}

/** The message `call` failed with. */
async function failureOf(call: Promise<unknown>): Promise<string> {
  let answer: unknown;
  try {
    answer = await call;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`the call did not fail: ${JSON.stringify(answer)?.slice(0, 300)}`);
}

const provider = servedRecord();
type Handle = OpenAnswer<Awaited<ReturnType<typeof provider.open>>["handle"]>["handle"];

function contextOf(port: number, engine: "presto" | "trino", policy: Partial<OpenPolicy> = {}, user = "libredb") {
  const context = openContext(port, { engine, policy });
  return { ...context, connection: { host: "127.0.0.1", port, user, database: "memory" } };
}

/** A session, once the cluster reads a table: the coordinator answers `SELECT 1` before it has a node to read with. */
async function opened(port: number): Promise<Handle> {
  let lastError: unknown;
  for (let i = 0; i < 150; i++) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- the coordinator is polled until it answers.
      const { handle } = await provider.open(contextOf(port, "presto"));
      const request = { statement: "SELECT count(*) FROM tpch.tiny.nation", page: { unlimited: true } } as const;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await pageOf(await provider.console.execute(handle, request, callContext()));
      return handle;
    } catch (error) {
      lastError = error;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await sleep(1000);
    }
  }
  throw new Error(`the live Presto container did not answer: ${lastError}`);
}

/** The calls of one session. */
function callsOf(handle: Handle) {
  const execute = (statement: string, request: Partial<ExecuteRequest> = {}): Promise<ExecuteAnswer> =>
    provider.console.execute(handle, { statement, page: { unlimited: true }, ...request }, callContext());
  const rows = async (statement: string) => (await pageOf(await execute(statement), 100_000)).rows;
  return {
    execute,
    rows,
    cell: async (statement: string) => (await rows(statement))[0]?.[0],
    cancel: (runId: string) => provider.console.cancel!(handle, { runId }, callContext()),
    source: async (name: string, kind: string) => {
      const answer = await provider.objects!.source!(handle, { path: ["memory", "app", name], kind }, callContext());
      return answer.parts[0]!;
    },
    kill: (target: string) => provider.maintenance!.run!(handle, { operation: "kill", target }, callContext()),
    close: () => provider.close(handle, callContext()),
  };
}

/** Sends `statement` straight into a read-only transaction of the server, past the package's reader. */
async function sentPastTheReader(port: number, statement: string): Promise<string> {
  const egress = loopbackEgress();
  const endpoint = { host: "127.0.0.1", port, secure: false, identity: "127.0.0.1", tunnelled: false, user: "libredb" };
  const transport = openHttpTransport(PRESTO_DIALECT, endpoint, (host) => egress.lookup(host));
  try {
    const transactionId = await transport.beginReadOnlyTransaction();
    try {
      await transport.query(statement, { transactionId });
      return "ran";
    } catch (error) {
      if (error instanceof TrinoTransportError && error.code !== null) return error.code;
      throw error;
    } finally {
      await transport.rollback(transactionId);
    }
  } finally {
    await transport.close();
  }
}

type Case = readonly [string, () => Promise<unknown>];

async function checks(port: number, release: Release): Promise<void> {
  const handle = await opened(port);
  const session = callsOf(handle);
  const { execute, rows, cell } = session;
  const readOnly = callsOf((await provider.open(contextOf(port, "presto", { refuseWrites: true }))).handle);
  const addressOf = (view: string) => ({ path: ["memory", "app", view], kind: "view", partId: "definition" }) as const;
  const plan = async (view: string, text: string): Promise<EditPlanAnswer> =>
    (await provider.objects!.edit!(
      handle,
      { action: "plan", ...addressOf(view), text },
      callContext(),
    )) as EditPlanAnswer;
  const apply = async (view: string, built: EditPlanAnswer): Promise<EditApplyAnswer> => {
    if (!built.built) throw new Error(`no plan: ${built.refusal.sentence}`);
    const { strategy, unit, session: pins, revision, consequences } = built;
    const request: EditApplyRequest = {
      ...{ action: "apply", ...addressOf(view), strategy, unit },
      ...{ session: pins, revision, consequences },
    };
    return (await provider.objects!.edit!(handle, request, callContext())) as EditApplyAnswer;
  };

  /** The state and the error of the last statement that held `tag`, once it is over. */
  const outcome = async (tag: string): Promise<unknown> => {
    // The text is put together here, so that this statement does not find itself.
    const [head, tail] = [tag.slice(0, 2), tag.slice(2)];
    const query = `SELECT query_id, state FROM system.runtime.queries WHERE query LIKE '%' || '${head}' || '${tail}' || '%' ORDER BY created DESC LIMIT 1`;
    for (let i = 0; i < 100; i++) {
      // oxlint-disable-next-line no-await-in-loop -- the cluster ends a statement a moment after it was asked to.
      const [row] = await rows(query);
      if (row?.[1] === "FAILED" || row?.[1] === "FINISHED") {
        // The table holds no error of a statement; what the server serves of the statement itself does.
        // oxlint-disable-next-line no-await-in-loop -- as above.
        const response = await fetch(`http://127.0.0.1:${port}/v1/query/${String(row[0])}`);
        // oxlint-disable-next-line no-await-in-loop -- as above.
        const { state, errorCode } = (await response.json()) as { state: string; errorCode?: { name: string } };
        return [state, errorCode?.name];
      }
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await sleep(100);
    }
    return "still running";
  };

  /** Waits until the server holds no transaction that a client began. */
  const noneOpen = async (): Promise<void> => {
    const query = "SELECT count(*) FROM system.runtime.transactions WHERE read_only AND NOT auto_commit_context";
    let open: unknown;
    for (let i = 0; i < 50; i++) {
      // oxlint-disable-next-line no-await-in-loop -- a rollback is seen a moment after it was asked for.
      open = await cell(query);
      if (open === 0) return;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await sleep(100);
    }
    throw new Error(`${open} transactions are still open`);
  };

  /** All of the catalog a write could change. */
  const state = async () => ({
    schemas: await rows("SELECT schema_name FROM memory.information_schema.schemata ORDER BY 1"),
    tables: await rows(
      "SELECT table_schema, table_name, table_type FROM memory.information_schema.tables ORDER BY 1, 2",
    ),
    columns: await rows(
      "SELECT table_name, column_name FROM memory.information_schema.columns WHERE table_schema = 'app' ORDER BY 1, 2",
    ),
    orders: await rows("SELECT id, name FROM memory.app.orders ORDER BY 1"),
    names: await rows("SHOW CREATE VIEW memory.app.names"),
  });

  for (const statement of [
    "CREATE SCHEMA memory.app",
    "CREATE TABLE memory.app.orders (id bigint, name varchar)",
    "INSERT INTO memory.app.orders VALUES (1, 'a'), (2, 'b')",
    "CREATE VIEW memory.app.names AS SELECT name FROM memory.app.orders",
    ...(release.holdsMaterializedViews
      ? [
          "CREATE MATERIALIZED VIEW memory.app.totals AS SELECT name, count(*) AS n FROM memory.app.orders GROUP BY name",
        ]
      : []),
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- each statement needs the one before.
    await execute(statement);
  }

  const otherOwner: Case = [
    "the edit of another user's view tells whose rights it takes away",
    async () => {
      const alice = callsOf((await provider.open(contextOf(port, "presto", {}, "alice"))).handle);
      const text = async (view: string) => {
        const part = await session.source(view, "view");
        if (!("text" in part)) throw new Error("the view has no text");
        return part.text.replace("SELECT 1 a", "SELECT 2 a");
      };
      const owners = "SELECT table_name, view_owner FROM memory.information_schema.views WHERE table_name LIKE 'own_%'";
      const taken = [
        {
          loses: "transfers-security-principal",
          fact: { source: "information_schema.views.view_owner", observed: "alice" },
        },
      ];
      await alice.execute("CREATE VIEW memory.app.own_d SECURITY DEFINER AS SELECT 1 a");
      await alice.execute("CREATE VIEW memory.app.own_i SECURITY INVOKER AS SELECT 1 a");
      const [definer, invoker] = [await plan("own_d", await text("own_d")), await plan("own_i", await text("own_i"))];
      same("what the plan tells", definer.built && definer.consequences, taken);
      same("what it tells of a view with its reader's rights", invoker.built && invoker.consequences, []);
      same("the owners before", await rows(`${owners} ORDER BY 1`), [
        ["own_d", "alice"],
        ["own_i", null],
      ]);
      same("the apply", (await apply("own_d", definer)).outcome, "applied");
      same("the other apply", (await apply("own_i", invoker)).outcome, "applied");
      same("the owners afterwards", await rows(`${owners} ORDER BY 1`), [
        ["own_d", "libredb"],
        ["own_i", null],
      ]);
      const own = await plan("own_d", (await text("own_d")).replace("SELECT 2 a", "SELECT 3 a"));
      same("what the plan tells of an own view", own.built && own.consequences, []);
      // The same text again, by its first owner: the text did not move and the owner did.
      await alice.execute((await text("own_d")).replace("CREATE VIEW", "CREATE OR REPLACE VIEW"));
      const moved = await apply("own_d", own);
      holds("an apply after the owner moved", JSON.stringify(moved).includes("ran as libredb"), moved);
      for (const view of ["own_d", "own_i"]) {
        // oxlint-disable-next-line no-await-in-loop -- one view after the other.
        await alice.execute(`DROP VIEW memory.app.${view}`);
      }
      await alice.close();
    },
  ];

  const cases: Case[] = [
    [
      "a connection of the type Trino is told that the server is Presto",
      async () =>
        same(
          "the sentence",
          await failureOf(provider.open(contextOf(port, "trino"))),
          "This server is Presto: choose Presto as the connection's type.",
        ),
    ],
    [
      "an agent's session is refused",
      async () => {
        const context = contextOf(port, "presto", { readOnly: true, sendsStatements: true });
        holds("the sentence", (await failureOf(provider.open(context))).startsWith("Agent mode is closed"), context);
      },
    ],
    [
      "the tree lists catalogs, schemas, counts, tables and columns",
      async () => {
        const tree = provider.objects!.tree!;
        const top = await tree(handle, { action: "containers" }, callContext());
        same(
          "the catalogs",
          "containers" in top && top.containers.map(({ name }) => name).filter((name) => name !== "tpcds"),
          ["jmx", "memory", "system", "tpch"],
        );
        const container = ["memory", "app"];
        same("the counts", await tree(handle, { action: "count", container }, callContext()), {
          counts: { table: { count: release.holdsMaterializedViews ? 2 : 1 }, view: { count: 1 } },
        });
        const listed = await tree(handle, { action: "list", container, kind: "table" }, callContext());
        same("the tables", "objects" in listed && listed.objects.map(({ name }) => name).sort(), [
          "orders",
          ...(release.holdsMaterializedViews ? ["totals"] : []),
        ]);
        const described = await tree(
          handle,
          { action: "describe", path: [...container, "orders"], kind: "table" },
          callContext(),
        );
        same("the columns", "detail" in described && described.detail.columns.map(({ name, type }) => [name, type]), [
          ["id", "bigint"],
          ["name", "varchar"],
        ]);
      },
    ],
    [
      "each source is the server's own text",
      async () => {
        for (const [name, kind, beginning] of [
          ["orders", "table", "CREATE TABLE memory.app.orders ("],
          ...(release.holdsMaterializedViews
            ? ([["totals", "table", "CREATE MATERIALIZED VIEW memory.app.totals"]] as const)
            : []),
          ["names", "view", "CREATE VIEW memory.app.names"],
        ] as const) {
          // oxlint-disable-next-line no-await-in-loop -- one source after the other.
          const part = await session.source(name, kind);
          // 0.300 prints the names of a view in quotes, and 0.287 does not.
          holds(name, "text" in part && part.text.replaceAll('"', "").startsWith(beginning), part);
        }
      },
    ],
    [
      "values of every family of types",
      async () => {
        const [row] = await rows(`SELECT ${VALUES.map(([sql]) => sql).join(", ")}`);
        for (const [at, [sql, expected]] of VALUES.entries()) same(sql, row?.[at], expected);
      },
    ],
    [
      "a row of very many items shows its lists as their text, and one of fewer as values",
      async () => {
        // Two items for each map: its place in the list, and its own key.
        const maps =
          "flatten(transform(sequence(1, n), x -> transform(sequence(1, 1000), y -> MAP(ARRAY['34'], ARRAY[1]))))";
        for (const { execute: run } of [session, readOnly]) {
          // oxlint-disable-next-line no-await-in-loop -- one connection after the other.
          const page = await pageOf(
            await run(`SELECT n, ${maps} AS maps FROM UNNEST(ARRAY[100, 300]) AS t (n) ORDER BY n`),
          );
          const [[, few], [, many]] = page.rows as [[number, unknown[]], [number, string]];
          same("the values", [few.length, few[0], few.at(-1)], [100_000, { "34": 1 }, { "34": 1 }]);
          same("the text", [typeof many, (JSON.parse(many) as unknown[]).length], ["string", 300_000]);
          same("the close", page.sourceEnd, { rowCount: 2, warnings: [staysTextWarning(["maps"])] });
        }
      },
    ],
    [
      "a page past the first is read with OFFSET",
      async () =>
        same("the page", await rows("SELECT nationkey FROM tpch.tiny.nation ORDER BY 1 OFFSET 5 LIMIT 2"), [[5], [6]]),
    ],
    [
      "a table that is not there is told in the server's words",
      async () => {
        const message = await failureOf(execute("SELECT * FROM memory.app.gone"));
        holds("the message", /Table .* does not exist$/.test(message), message);
      },
    ],
    [
      "a page of 500 of a million rows ends its statement on the cluster",
      async () => {
        const page = await pageOf(await execute(`${MILLION} -- page-500`), 500);
        same("the rows", page.rows.length, 500);
        same("the statement", await outcome("page-500"), ["FAILED", "USER_CANCELED"]);
      },
    ],
    [
      "a whole table is read to its end",
      async () => {
        const page = await pageOf(await execute("SELECT orderkey FROM tpch.sf1.orders"), 2_000_000);
        same("the rows", page.rows.length, 1_500_000);
        same("the close", page.sourceEnd, { rowCount: 1_500_000 });
      },
    ],
    [
      "a cancel ends a statement whose rows wait",
      async () => {
        const answer = await execute(`${MILLION} -- cancel-me`, { runId: "run-1" });
        same("the cancel", await session.cancel("run-1"), { cancelled: true });
        same("the statement", await outcome("cancel-me"), ["FAILED", "USER_CANCELED"]);
        await answer.results[0]!.close();
      },
    ],
    [
      "a cancel, an abort and both in either order end a statement that has just begun",
      () =>
        cancelInEveryOrder({
          execute: (statement, runId, signal) =>
            provider.console.execute(handle, { statement, runId, page: { unlimited: true } }, callContext(signal)),
          cancel: session.cancel,
          rows,
        }),
    ],
    [
      "a cancel while the first link never left, or was not answered yet, leaves nothing written and nothing running",
      () =>
        cancelOnHeldLink({
          port,
          schema: "memory.app",
          rows,
          open: async (address, socketEgress) => {
            const context = contextOf(address.port, "presto");
            const { handle: other } = await provider.open({
              ...context,
              connection: { ...context.connection, ...address },
              socketEgress,
            });
            return {
              execute: (statement, runId, signal) =>
                provider.console.execute(other, { statement, runId, page: { unlimited: true } }, callContext(signal)),
              cancel: (runId) => provider.console.cancel!(other, { runId }, callContext()),
              close: () => provider.close(other, callContext()),
            };
          },
        }),
    ],
    [
      "a plan is drawn",
      async () => {
        const built = planStatement(
          "presto-json",
          "SELECT name, count(*) FROM tpch.tiny.nation GROUP BY name",
          "estimate",
          SQL_GRAMMARS.presto,
        );
        if (!("statement" in built)) throw new Error("no plan statement was built");
        const plan = renderPlan("presto-json", [{ "Query Plan": await cell(built.statement) }]);
        holds("the plan", JSON.stringify(plan?.root).includes('"label":"Output[name, _col1]"'), plan?.root);
      },
    ],
    [
      "every panel and the health are read",
      async () => {
        const read = (panel: "overview" | "performance" | "storage") =>
          provider.monitoring!.panel!(handle, { panel }, callContext());
        for (const panel of ["overview", "performance", "storage"] as const) {
          // oxlint-disable-next-line no-await-in-loop -- one panel after the other.
          holds(panel, Object.keys(await read(panel)).length > 0, panel);
        }
        const rate = await read("performance");
        holds("the rate", JSON.stringify(rate).includes("queriesPerSecond"), rate);
        const limited = { limit: 5 };
        const sessions = await provider.monitoring!.panel!(
          handle,
          { panel: "activeSessions", ...limited },
          callContext(),
        );
        const [own] = "activeSessions" in sessions ? sessions.activeSessions : [];
        const age = Date.now() - Number(own?.queryStart);
        holds("the start of the statement that lists itself", Math.abs(age) < 120_000, sessions);
        await provider.monitoring!.panel!(handle, { panel: "slowQueries", ...limited }, callContext());
        const { handle: tpch } = await provider.open({
          ...contextOf(port, "presto"),
          connection: { host: "127.0.0.1", port, user: "libredb", database: "tpch", schema: "tiny" },
        });
        const tables = await provider.monitoring!.panel!(tpch, { panel: "tables", schema: "tiny" }, callContext());
        holds("the row count of nation", JSON.stringify(tables).includes('"rowCount":25'), tables);
        await provider.close(tpch, callContext());
        // The memory connector counts no rows, which is what is told, and not that the view beside the table has none.
        const uncounted = await failureOf(
          provider.monitoring!.panel!(handle, { panel: "tables", schema: "app" }, callContext()),
        );
        holds("the tables of a catalog with a view", uncounted.includes("null row count"), uncounted);
        await provider.health(handle, callContext());
      },
    ],
    [
      "Terminate Query ends a running statement",
      async () => {
        const answer = await execute(`${MILLION} -- end-me`);
        const id = await cell(
          "SELECT query_id FROM system.runtime.queries WHERE query LIKE '%' || 'end' || '-me%' AND state = 'RUNNING'",
        );
        same("the answer", (await session.kill(String(id))).success, true);
        same("the statement", await outcome("end-me"), ["FAILED", "ADMINISTRATIVELY_KILLED"]);
        await answer.results[0]!.close();
      },
    ],
    [
      release.printsSecurity ? "a view is edited in its source" : "the edit of a view is not offered",
      async () => {
        const part = await session.source("names", "view");
        if (!("text" in part)) throw new Error("the view has no text");
        const text = part.text.replace(/SELECT[^]*?FROM/, "SELECT id, name\nFROM");
        const planned = await plan("names", text);
        if (!release.printsSecurity) {
          same("the offer", part.edit?.offered, false);
          same("the plan", !planned.built && planned.refusal.refusal, "unsupported");
          return;
        }
        same("the offer", part.edit?.offered, true);
        same("the apply", await apply("names", planned), {
          outcome: "applied",
          revision: ((await plan("names", `${text} `)) as EditPlanAnswer & { built: true }).revision,
        });
        same("its rows", await rows("SELECT * FROM memory.app.names ORDER BY 1"), [
          [1, "a"],
          [2, "b"],
        ]);
        same("a stale plan", (await apply("names", planned)).outcome, "conflict");
        const unqualified = await apply("names", await plan("names", text.replace("memory.app.orders", "orders")));
        holds("a name with no schema", JSON.stringify(unqualified).includes("Schema must be specified"), unqualified);
        holds(
          "the view after it",
          JSON.stringify(await session.source("names", "view")).includes("memory.app.orders"),
          0,
        );
      },
    ],
    ...(release.printsSecurity ? [otherOwner] : []),
    [
      "a read-only connection refuses every write, and the server's transaction refuses it too",
      async () => {
        const before = await state();
        for (const statement of WRITES) {
          // oxlint-disable-next-line no-await-in-loop -- one write after the other.
          const refused = await failureOf(readOnly.execute(statement));
          holds(statement, refused.startsWith("Only a statement that begins with SELECT"), refused);
          // oxlint-disable-next-line no-await-in-loop -- as above.
          const code = await sentPastTheReader(port, statement);
          // A form a release or its memory catalog has none of is refused before the transaction is asked.
          holds(statement, ["READ_ONLY_VIOLATION", "NOT_SUPPORTED", "SYNTAX_ERROR"].includes(code), code);
        }
        same("the catalog afterwards", await state(), before);
        await noneOpen();
        return `${WRITES.length} writes, each refused twice`;
      },
    ],
    [
      "a read-only connection reads, and leaves no transaction behind",
      async () => {
        same("the rows", await readOnly.rows("SELECT id FROM memory.app.orders ORDER BY 1 OFFSET 1 LIMIT 1"), [[2]]);
        const page = await pageOf(await readOnly.execute(`${MILLION} -- read-only-page`), 500);
        same("the rows of a page", page.rows.length, 500);
        same("the statement", await outcome("read-only-page"), ["FAILED", "USER_CANCELED"]);
        await failureOf(readOnly.execute("SELECT * FROM memory.app.gone"));
        const run = failureOf(
          readOnly.execute("SELECT count(*) FROM tpch.sf10.lineitem a CROSS JOIN tpch.tiny.lineitem b", {
            runId: "run-2",
          }),
        );
        await sleep(20);
        same("the cancel", await readOnly.cancel("run-2"), { cancelled: true });
        await run;
        await noneOpen();
        await readOnly.execute(`${MILLION} -- close-me`);
        await readOnly.close();
        same("the statement a close ended", await outcome("close-me"), ["FAILED", "USER_CANCELED"]);
        await noneOpen();
      },
    ],
    [
      "the server lists no function that was not read through",
      async () => {
        const known = new Set(release.functions.split("\n"));
        const listed = new Set((await rows("SHOW FUNCTIONS")).map(([name]) => String(name)));
        same(
          "the new names",
          [...listed].filter((name) => !known.has(name)),
          [],
        );
        return `${listed.size} names`;
      },
    ],
  ];

  let failed = 0;
  for (const [name, check] of cases) {
    const started = performance.now();
    try {
      // oxlint-disable-next-line no-await-in-loop -- one case after the other, each on the same session.
      const said = await check();
      console.log(
        `ok    ${name}${typeof said === "string" ? `: ${said}` : ""} (${Math.round(performance.now() - started)} ms)`,
      );
    } catch (error) {
      failed += 1;
      console.log(`FAIL  ${name}: ${(error as Error).message}`);
    }
  }
  await session.close();
  console.log(`${cases.length - failed} of ${cases.length} cases passed`);
  if (failed > 0) process.exitCode = 1;
}

const asked = process.argv.slice(2);
for (const name of asked.length === 0 ? Object.keys(RELEASES) : asked) {
  const release = RELEASES[name];
  if (release === undefined) throw new Error(`no release ${name}: ${Object.keys(RELEASES).join(", ")}`);
  const started = performance.now();
  try {
    const port = startPresto(release.image);
    console.log(
      `Presto ${name} on ${process.versions.bun === undefined ? `Node ${process.version}` : `Bun ${Bun.version}`}`,
    );
    // oxlint-disable-next-line no-await-in-loop -- one container at a time.
    await checks(port, release);
  } finally {
    docker(["rm", "-f", CONTAINER]);
  }
  console.log(`Presto ${name}: ${Math.round((performance.now() - started) / 1000)} s`);
}
