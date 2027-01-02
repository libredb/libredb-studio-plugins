/**
 * The record as Studio's host reaches it: every call the manifest offers, served through the SDK's `serve` over the
 * package's own implementation, and answered by the session over a fake `pg` (tests/helpers/served.ts).
 *
 * What the legacy provider answered for each call, ported: the open's probes and their refinement, the agent role check,
 * execute with its parameters and the server's notices, the cancel of a run, the end of a scope that left a transaction
 * open, the transaction facet, the agent's read-only execute, the tree, the source, the routine edit's plan, current
 * read and apply, the health, the panels and pool statistics, maintenance, and the Test Connection check over the
 * startup notices.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  type ActiveSessionDetails,
  checkRefinement,
  type EditApplyAnswer,
  type EditApplyRequest,
  type EditPlanAnswer,
  type EditPosition,
  type ExecuteRequest,
  sessionCalls,
  transactionalDdlNotGuaranteed,
} from "@libredb/provider-sdk/calls";
import { composeCalls } from "@libredb/provider-sdk/compose";
import type { Calls } from "@libredb/provider-sdk/manifest";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { AGENT_FUNCTIONS_SQL } from "../../src/agent-read";
import {
  AGENT_STATEMENTS,
  callContext,
  EDITOR,
  fake,
  implementation,
  openContext,
  opened,
  positionOf,
  rejection,
  refusalOf,
  resetFake,
  resultsOf,
  ServerText,
  served,
  serverError,
  statementsSent,
  textsOf,
} from "../helpers/served";

import { COMPATIBLE_VERSIONS, PARTIAL_VERSIONS } from "../fixtures/compatible-versions";

beforeEach(resetFake);
afterEach(resetFake);

const ROUTINE_PATH = ["app", "order_total(integer)"];
const DEFINITION =
  "CREATE OR REPLACE FUNCTION app.order_total(integer)\n RETURNS integer\n LANGUAGE sql\nAS $function$SELECT $1$function$\n";
/** The revision the server answers for DEFINITION: its md5, the basis the plan names. */
const definitionMd5 = createHash("md5").update(DEFINITION).digest("hex");

/** A routine's source row as `SOURCE_ROUTINE_SQL` answers it on a server whose role owns the routine. */
function routineRow(definition = DEFINITION) {
  return {
    rows: [
      {
        definition,
        revision: definitionMd5,
        owner: "studio",
        may_replace: true,
        search_path: '"$user", public',
        check_function_bodies: "on",
      },
    ],
  };
}

describe("the open", () => {
  test("an editor's open answers the engine user, the explain grammar and the maintenance placements the probes measured, and withdraws nothing", async () => {
    const { answer } = await opened(EDITOR);

    expect(answer.engineUser).toBe("studio");
    expect(answer.refine).toEqual({
      explain: "postgres-json",
      maintenance: [
        { operation: "vacuum", perEntity: true, global: true },
        { operation: "analyze", perEntity: true, global: true },
        { operation: "reindex", perEntity: true, global: true },
      ],
    });
  });

  test("a server that refuses VACUUM and REINDEX is offered neither, and its whole-database ANALYZE goes with VACUUM", async () => {
    // CockroachDB v26.3.2's answers, measured 2026-10-04 (#1387): 42601 for VACUUM and both REINDEX forms.
    fake.grammarRefused.add("VACUUM ANALYZE");
    fake.grammarRefused.add('VACUUM ANALYZE public."libredb_maintenance_probe"');
    fake.grammarRefused.add('REINDEX TABLE public."libredb_maintenance_probe"');
    fake.grammarRefused.add('REINDEX DATABASE "app"');

    const { answer } = await opened(EDITOR);

    expect(answer.refine?.maintenance).toEqual([
      { operation: "vacuum", perEntity: false, global: false },
      { operation: "analyze", perEntity: true, global: false },
      { operation: "reindex", perEntity: false, global: false },
    ]);
  });

  test("a second served open to the same server reuses cached maintenance capabilities without probing", async () => {
    fake.grammarRefused.add("VACUUM ANALYZE");
    fake.grammarRefused.add('VACUUM ANALYZE public."libredb_maintenance_probe"');
    fake.grammarRefused.add('REINDEX TABLE public."libredb_maintenance_probe"');
    fake.grammarRefused.add('REINDEX DATABASE "served_cache_db"');
    const context = openContext(EDITOR, { host: "served-cache.example.test", database: "served_cache_db" });

    const first = await served().open(context);
    expect(first.refine?.maintenance).toEqual([
      { operation: "vacuum", perEntity: false, global: false },
      { operation: "analyze", perEntity: true, global: false },
      { operation: "reindex", perEntity: false, global: false },
    ]);
    expect(fake.sent.some((sent) => sent.sql === "SELECT 1/0")).toBe(true);

    fake.sent.length = 0;
    fake.grammarRefused.clear();
    const second = await served().open(context);

    expect(second.refine?.maintenance).toEqual([
      { operation: "vacuum", perEntity: false, global: false },
      { operation: "analyze", perEntity: true, global: false },
      { operation: "reindex", perEntity: false, global: false },
    ]);
    expect(
      fake.sent.some(
        (sent) =>
          sent.sql === "BEGIN" ||
          sent.sql === "SELECT 1/0" ||
          sent.sql === "ROLLBACK" ||
          /^(VACUUM|ANALYZE|REINDEX)\b/.test(sent.sql),
      ),
    ).toBe(false);
  });

  test("different version() texts, SSH tunnels, connection strings, MAINTENANCE_UNMEASURED and undefined failures behave per contract", async () => {
    // Different version() texts on the same host/port/database must not share cache.
    const sameEndpoint = openContext(EDITOR, { host: "served-ver.example.test", database: "app" });
    fake.serverVersion = "PostgreSQL 18.0";
    fake.grammarRefused.add("VACUUM ANALYZE");
    const firstVer = await served().open(sameEndpoint);
    expect(firstVer.refine?.maintenance).toEqual([
      { operation: "vacuum", perEntity: true, global: false },
      { operation: "analyze", perEntity: true, global: false },
      { operation: "reindex", perEntity: true, global: true },
    ]);

    fake.sent.length = 0;
    fake.grammarRefused.clear();
    fake.serverVersion = "CockroachDB CCL v26.4.1";
    fake.grammarRefused.add("VACUUM ANALYZE");
    fake.grammarRefused.add('VACUUM ANALYZE public."libredb_maintenance_probe"');
    fake.grammarRefused.add('REINDEX TABLE public."libredb_maintenance_probe"');
    fake.grammarRefused.add('REINDEX DATABASE "app"');
    const secondVer = await served().open(sameEndpoint);
    expect(fake.sent.some((sent) => sent.sql === "SELECT 1/0")).toBe(true);
    expect(secondVer.refine?.maintenance).toEqual([
      { operation: "vacuum", perEntity: false, global: false },
      { operation: "analyze", perEntity: true, global: false },
      { operation: "reindex", perEntity: false, global: false },
    ]);

    // Tunnelled opens key by tunnelFarEnd rather than local forward.
    fake.grammarRefused.clear();
    fake.serverVersion = "PostgreSQL 18.4";
    const tunnelOne = openContext(
      EDITOR,
      { host: "127.0.0.1", port: 51001, database: "app" },
      { tunnelFarEnd: { host: "far.internal", port: 5432 } },
    );
    await served().open(tunnelOne);
    fake.sent.length = 0;
    const tunnelTwo = openContext(
      EDITOR,
      { host: "127.0.0.1", port: 51002, database: "app" },
      { tunnelFarEnd: { host: "far.internal", port: 5432 } },
    );
    await served().open(tunnelTwo);
    expect(fake.sent.some((sent) => sent.sql === "SELECT 1/0")).toBe(false);

    // Connection string resolves host/port/database from client config, ignoring credentials.
    const csBase = openContext(EDITOR);
    await served().open({
      ...csBase,
      connection: { connectionString: "postgresql://u1:pw1@cs-served.example.test:5433/sales" },
    });
    fake.sent.length = 0;
    await served().open({
      ...csBase,
      connection: { connectionString: "postgresql://u2:pw2@cs-served.example.test:5433/sales" },
    });
    expect(fake.sent.some((sent) => sent.sql === "SELECT 1/0")).toBe(false);

    // RisingWave MAINTENANCE_UNMEASURED is cached.
    fake.beginOpens = false;
    const rwCtx = openContext(EDITOR, { host: "rw-served.example.test", database: "dev" });
    const rwFirst = await served().open(rwCtx);
    expect(rwFirst.refine?.maintenance).toEqual([
      { operation: "vacuum", perEntity: false, global: false },
      { operation: "analyze", perEntity: false, global: false },
      { operation: "reindex", perEntity: false, global: false },
    ]);
    fake.sent.length = 0;
    fake.beginOpens = true;
    const rwSecond = await served().open(rwCtx);
    expect(fake.sent.some((sent) => sent.sql === "SELECT 1/0")).toBe(false);
    expect(rwSecond.refine?.maintenance).toEqual(rwFirst.refine?.maintenance);

    // Failed probe returning undefined is not cached and retries on next open.
    const failCtx = openContext(EDITOR, { host: "retry-served.example.test", database: "app" });
    fake.beginOpens = false;
    fake.answer = (sql) => (sql === "SELECT 1" ? { fails: serverError("connection reset", "08006") } : { rows: [] });
    const failedOpen = await served().open(failCtx);
    expect(failedOpen.refine?.maintenance).toBeUndefined();

    fake.beginOpens = true;
    fake.answer = () => ({ rows: [] });
    fake.sent.length = 0;
    const recoveredOpen = await served().open(failCtx);
    expect(fake.sent.some((sent) => sent.sql === "SELECT 1/0")).toBe(true);
    expect(recoveredOpen.refine?.maintenance).toEqual([
      { operation: "vacuum", perEntity: true, global: true },
      { operation: "analyze", perEntity: true, global: true },
      { operation: "reindex", perEntity: true, global: true },
    ]);

    // Unexpected probe error (e.g. query timeout) while block stays aborted is not cached and recovers next open.
    const transientCtx = openContext(EDITOR, { host: "transient-served.example.test", database: "app" });
    fake.abortedErrors.set('REINDEX TABLE public."libredb_maintenance_probe"', new Error("Query read timeout"));
    const transientOpen = await served().open(transientCtx);
    expect(transientOpen.refine?.maintenance).toEqual([
      { operation: "vacuum", perEntity: true, global: true },
      { operation: "analyze", perEntity: true, global: true },
      { operation: "reindex", perEntity: false, global: true },
    ]);

    fake.abortedErrors.clear();
    fake.sent.length = 0;
    const secondTransientOpen = await served().open(transientCtx);
    expect(fake.sent.some((sent) => sent.sql === "SELECT 1/0")).toBe(true);
    expect(secondTransientOpen.refine?.maintenance).toEqual([
      { operation: "vacuum", perEntity: true, global: true },
      { operation: "analyze", perEntity: true, global: true },
      { operation: "reindex", perEntity: true, global: true },
    ]);

    fake.sent.length = 0;
    const thirdTransientOpen = await served().open(transientCtx);
    expect(fake.sent.some((sent) => sent.sql === "SELECT 1/0")).toBe(false);
    expect(thirdTransientOpen.refine?.maintenance).toEqual(secondTransientOpen.refine?.maintenance);
  });

  test("a server that cannot run the routine edit's guard has the object edit withdrawn", async () => {
    fake.routineGuard = false;

    const { answer } = await opened(EDITOR);

    expect(answer.refine?.calls).toEqual({ objects: { edit: "not-offered" } });
  });

  test("the agent's statement session refuses a privileged role as an execution profile refusal with its deny code", async () => {
    fake.principal = { ...fake.principal, is_superuser: true };

    const refused = refusalOf(await rejection(served().open(openContext(AGENT_STATEMENTS))));

    expect(refused.kind).toBe("execution-profile");
    expect(refused.reasonCode).toBe("PROFILE_PRIVILEGES_TOO_BROAD");
    expect(refused.message).toContain("(is_superuser)");
  });

  test("the agent's statement session opens on a least-privilege role and sends no editor probe", async () => {
    const { answer } = await opened(AGENT_STATEMENTS);

    // No `version()` probe runs under the read-only profile, so server identity is unestablished and
    // transactional DDL is conservatively withdrawn without widening the probe surface.
    expect(answer.refine).toEqual({ transactionalDdl: "not-guaranteed" });
    expect(fake.sent.some((sent) => sent.sql === "SELECT version() as version")).toBe(false);
    expect(fake.sent.some((sent) => sent.sql.startsWith("DO $probe$"))).toBe(false);
  });

  test.each([
    ...[...COMPATIBLE_VERSIONS, ...PARTIAL_VERSIONS].map(({ version }) => version),
    // Synthetic build details after the prefixes in https://github.com/libredb/libredb-studio-plugins/pull/474#pullrequestreview-6568143565
    "PostgreSQL 17.12 - Percona Server for PostgreSQL 17.12.1 on x86_64-linux, compiled by gcc, 64-bit",
    "PostgreSQL 14.4 (Apache Cloudberry 2.1.0-incubating build dev) on x86_64-linux, compiled by gcc, 64-bit compiled on Dec  1 2026 12:00:00",
    "PostgreSQL 15.20 (Raspbian 15.20-0+deb12u1) on arm-linux-gnueabihf, compiled by gcc, 32-bit",
  ])("open omits transactionalDdl for %s", async (version) => {
    fake.serverVersion = version;
    const { answer } = await opened(EDITOR);
    const declaredCalls = composeCalls(manifest.calls as Calls);
    expect(fake.sent.filter((sent) => sent.sql === "SELECT version() as version")).toHaveLength(1);
    expect(Object.hasOwn(answer.refine ?? {}, "transactionalDdl")).toBe(false);
    expect(transactionalDdlNotGuaranteed(answer.refine)).toBe(false);
    expect(checkRefinement(declaredCalls, answer.refine)).toEqual([]);
    expect(sessionCalls(declaredCalls, answer.refine).console.transaction).toBe("offered");
  });

  test.each(["UnknownSQL", "Materialize", "RisingWave", "YugabyteDB"])(
    "open withdraws only the DDL guarantee for %s compared with native PostgreSQL",
    async (version) => {
      const native = await opened(EDITOR);
      fake.sent.length = 0;
      fake.serverVersion = version;
      const { answer } = await opened(EDITOR);
      const declaredCalls = composeCalls(manifest.calls as Calls);
      expect(fake.sent.filter((sent) => sent.sql === "SELECT version() as version")).toHaveLength(1);
      expect(answer.refine).toEqual({ ...native.answer.refine, transactionalDdl: "not-guaranteed" });
      expect(checkRefinement(declaredCalls, answer.refine)).toEqual([]);
      expect(sessionCalls(declaredCalls, answer.refine).console.transaction).toBe("offered");
    },
  );

  test("transactionalDdl is derived from the single open version() read without duplicate queries or withdrawing ordinary transactions", async () => {
    const declaredCalls = composeCalls(manifest.calls as Calls);
    const versionQueries = () => fake.sent.filter((sent) => sent.sql === "SELECT version() as version").length;

    // Native PostgreSQL: omits transactionalDdl and sends SELECT version() once on both miss and cache hit.
    const nativeCtx = openContext(EDITOR, { host: "tx-ddl-native.example.test", database: "app" });
    const nativeFirst = await served().open(nativeCtx);
    expect(versionQueries()).toBe(1);
    expect(nativeFirst.refine && Object.hasOwn(nativeFirst.refine, "transactionalDdl")).toBe(false);
    expect(transactionalDdlNotGuaranteed(nativeFirst.refine)).toBe(false);
    expect(checkRefinement(declaredCalls, nativeFirst.refine)).toEqual([]);

    fake.sent.length = 0;
    const nativeSecond = await served().open(nativeCtx);
    expect(versionQueries()).toBe(1);
    expect(nativeSecond.refine && Object.hasOwn(nativeSecond.refine, "transactionalDdl")).toBe(false);
    expect(transactionalDdlNotGuaranteed(nativeSecond.refine)).toBe(false);

    // CockroachDB: withdraws transactionalDdl while preserving ordinary transactions and maintenance/explain refinements.
    fake.sent.length = 0;
    fake.serverVersion = "CockroachDB CCL v26.4.1 (x86_64-pc-linux-gnu)";
    const crdbProvider = served();
    const crdbOpen = await crdbProvider.open(
      openContext(EDITOR, { host: "tx-ddl-crdb.example.test", database: "app" }),
    );
    expect(versionQueries()).toBe(1);
    expect(crdbOpen.refine?.transactionalDdl).toBe("not-guaranteed");
    expect(transactionalDdlNotGuaranteed(crdbOpen.refine)).toBe(true);
    expect(checkRefinement(declaredCalls, crdbOpen.refine)).toEqual([]);
    expect(sessionCalls(declaredCalls, crdbOpen.refine).console.transaction).toBe("offered");
    const begin = await crdbProvider.console.transaction?.(crdbOpen.handle, { action: "begin" }, callContext());
    expect(begin?.sessionState).toBe("in-transaction");
    const rollback = await crdbProvider.console.transaction?.(crdbOpen.handle, { action: "rollback" }, callContext());
    expect(rollback?.sessionState).toBe("not-in-transaction");

    // YugabyteDB: withdraws transactionalDdl on both miss and maintenance-cache hit with one version() query per open.
    fake.sent.length = 0;
    fake.serverVersion =
      "PostgreSQL 15.12-YB-2026.1.1.1-b0 on aarch64-unknown-linux-gnu, compiled by clang version 21.1.1 (https://github.com/yugabyte/llvm-project.git efca861cc42178cc4c555d605b36c79d7d121cc1), 64-bit";
    const ybCtx = openContext(EDITOR, { host: "tx-ddl-yb.example.test", database: "app" });
    const ybFirst = await served().open(ybCtx);
    expect(versionQueries()).toBe(1);
    expect(ybFirst.refine?.transactionalDdl).toBe("not-guaranteed");
    fake.sent.length = 0;
    const ybSecond = await served().open(ybCtx);
    expect(versionQueries()).toBe(1);
    expect(ybSecond.refine?.transactionalDdl).toBe("not-guaranteed");
    expect(sessionCalls(declaredCalls, ybSecond.refine).console.transaction).toBe("offered");

    // Version query failure or empty result withdraws transactionalDdl conservatively.
    fake.sent.length = 0;
    fake.answer = (sql) =>
      sql === "SELECT version() as version" ? { fails: serverError("no version", "42883") } : { rows: [] };
    const failedVer = await served().open(openContext(EDITOR, { host: "tx-ddl-fail.example.test", database: "app" }));
    expect(versionQueries()).toBe(1);
    expect(failedVer.refine?.transactionalDdl).toBe("not-guaranteed");

    // Server-level open (no database) classifies from the maintenance database's version().
    fake.sent.length = 0;
    fake.answer = () => ({ rows: [] });
    fake.serverVersion = "PostgreSQL 13.14.0-RisingWave-3.1.1";
    const serverLevelOpen = await served().open(
      openContext(EDITOR, { host: "tx-ddl-server.example.test", database: "" }, { serverLevel: true }),
    );
    expect(versionQueries()).toBe(1);
    expect(serverLevelOpen.refine?.transactionalDdl).toBe("not-guaranteed");

    // SSH-tunneled open classifies from the tunnelled server's version() and preserves tunnelFarEnd caching.
    fake.sent.length = 0;
    fake.serverVersion =
      "PostgreSQL 18.7 (a21afb5) on aarch64-unknown-linux-gnu, compiled by gcc (Ubuntu 13.3.0-6ubuntu2~24.04.1) 13.3.0, 64-bit";
    const tunnelOne = await served().open(
      openContext(
        EDITOR,
        { host: "127.0.0.1", port: 52001, database: "app" },
        { tunnelFarEnd: { host: "tx-ddl-far.example.test", port: 5432 } },
      ),
    );
    expect(versionQueries()).toBe(1);
    expect(tunnelOne.refine && Object.hasOwn(tunnelOne.refine, "transactionalDdl")).toBe(false);

    fake.sent.length = 0;
    fake.serverVersion = "PostgreSQL 11.2-YB-2026.1.2.0-b0";
    const tunnelTwo = await served().open(
      openContext(
        EDITOR,
        { host: "127.0.0.1", port: 52002, database: "app" },
        { tunnelFarEnd: { host: "tx-ddl-far.example.test", port: 5432 } },
      ),
    );
    expect(versionQueries()).toBe(1);
    expect(tunnelTwo.refine?.transactionalDdl).toBe("not-guaranteed");
  });

  test("an open with no egress service is refused before any pool is built", async () => {
    const ctx = openContext(EDITOR, {}, { socketEgress: undefined });

    const refused = refusalOf(await rejection(served().open(ctx)));

    expect(refused.kind).toBe("config");
    expect(fake.pools).toHaveLength(0);
  });
});

describe("console execute", () => {
  test("a statement runs with its parameters and answers its rows, its row count and its declared types", async () => {
    fake.answer = (sql) =>
      sql === "SELECT id, name FROM app.customers WHERE id = $1"
        ? {
            rows: [{ id: 7, name: "Ada" }],
            fields: [
              { name: "id", dataTypeID: 23 },
              { name: "name", dataTypeID: 25 },
            ],
          }
        : { rows: [] };
    const { provider, handle } = await opened();

    const answer = await provider.console.execute(
      handle,
      { statement: "SELECT id, name FROM app.customers WHERE id = $1", params: [7], page: { unlimited: true } },
      callContext(),
    );

    const [result] = await resultsOf(answer);
    expect(result?.rows).toEqual([{ id: 7, name: "Ada" }]);
    expect(result?.rowCount).toBe(1);
    expect(result?.columns).toEqual([
      { name: "id", type: "integer" },
      { name: "name", type: "text" },
    ]);
    expect(answer.pageApplied).toBe(false);
    expect(statementsSent().map((sent) => [sent.sql, sent.params])).toEqual([
      ["SELECT id, name FROM app.customers WHERE id = $1", [7]],
    ]);
  });

  test("a JSON document whose parse changed a number arrives parsed, with the server's text listed for its cell", async () => {
    const wide = '{"n": 9007199254740993}';
    const long = '{ "avg" : 0.33333333333333333333,\n"p": 19.90, "s": "şeker ₺" }';
    const fields = [
      { name: "id", dataTypeID: 23 },
      { name: "kept", dataTypeID: 114 },
      { name: "doc", dataTypeID: 3802 },
    ];
    const text = (value: string) => new ServerText(value);
    fake.answer = () => [
      {
        rows: [
          { id: 1, kept: text('{"p": 19.90, "s": "9007199254740993"}'), doc: text(wide) },
          { id: 2, kept: text(long), doc: null },
          { id: 3, kept: text(wide), doc: text("[1, 9007199254740993]") },
          { id: 4, kept: text('{"n": 1}'), doc: text("[2]") },
        ],
        fields,
      },
      // A statement that answers no column, for which the driver asks for no parser.
      { rows: [], fields: [], rowCount: 1 },
      { rows: [{ doc: null }, { doc: text(wide) }], fields: fields.slice(2) },
    ];
    const { provider, handle } = await opened();

    const answer = await provider.console.execute(
      handle,
      { statement: "SELECT * FROM docs; DELETE FROM docs; SELECT doc FROM docs", page: { unlimited: true } },
      callContext(),
    );

    // The cells are what they were without the texts.
    expect((await resultsOf(answer)).map((result) => result.rows)).toEqual([
      [
        { id: 1, kept: { p: 19.9, s: "9007199254740993" }, doc: { n: "9007199254740993" } },
        { id: 2, kept: { avg: 1 / 3, p: 19.9, s: "şeker ₺" }, doc: null },
        { id: 3, kept: { n: "9007199254740993" }, doc: [1, "9007199254740993"] },
        { id: 4, kept: { n: 1 }, doc: [2] },
      ],
      [{ doc: null }, { doc: { n: "9007199254740993" } }],
    ]);
    expect(await Promise.all(answer.results.map(textsOf))).toEqual([
      [
        { row: 0, column: 2, text: wide },
        { row: 1, column: 1, text: long },
        { row: 2, column: 1, text: wide },
        { row: 2, column: 2, text: "[1, 9007199254740993]" },
      ],
      [{ row: 1, column: 0, text: wide }],
    ]);
  });

  test("a statement inside a transaction and the agent's read answer their documents' texts too", async () => {
    const text = '{"n": 9007199254740993}';
    const fields = [{ name: "doc", dataTypeID: 3802 }];
    fake.answer = (sql) =>
      sql === "SELECT doc FROM docs" ? { rows: [{ doc: new ServerText(text) }], fields } : { rows: [] };
    const request = { statement: "SELECT doc FROM docs", page: { unlimited: true } } as const;
    const editor = await opened();
    await editor.provider.console.transaction?.(editor.handle, { action: "begin" }, callContext());
    const agent = await opened(AGENT_STATEMENTS);

    const answers = [
      await editor.provider.console.execute(editor.handle, { ...request, transaction: true }, callContext()),
      await agent.provider.console.execute(
        agent.handle,
        { ...request, readOnly: { budget: { maxRows: 10, maxBytes: 1_000 } } },
        callContext(),
      ),
    ];

    expect(await Promise.all(answers.map(({ results }) => textsOf(results[0])))).toEqual(
      answers.map(() => [{ row: 0, column: 0, text }]),
    );
  });

  test("each of many texts is its own document's, whatever their lengths, and past cells with none", async () => {
    // Lengths from 20 bytes to 70 KB, some of letters of two and three bytes.
    const textOf = (row: number) =>
      `{"n": ${BigInt("9007199254740993") + BigInt(2 * row)}, "s": "${"aş₺".repeat((row * row) % 97)}"}`;
    const long = `{"n": 9007199254740993, "s": "${"₺".repeat(700_000)}"}`;
    const texts = Array.from({ length: 6_000 }, (_, row) => (row === 3_000 ? long : textOf(row)));
    const cellOf = (row: number) =>
      row % 7 === 0 ? null : new ServerText(row % 5 === 0 ? '{"p": 19.90}' : (texts[row] as string));
    fake.answer = () => ({
      rows: texts.map((_, row) => ({ doc: cellOf(row) })),
      fields: [{ name: "doc", dataTypeID: 3802 }],
    });
    const { provider, handle } = await opened();

    const answer = await provider.console.execute(
      handle,
      { statement: "SELECT doc FROM docs", page: { unlimited: true } },
      callContext(),
    );
    expect(await textsOf(answer.results[0])).toEqual(
      texts.flatMap((text, row) => (row % 7 === 0 || row % 5 === 0 ? [] : [{ row, column: 0, text }])),
    );
  });

  test("the texts of an answer end once they and their documents pass what a page may hold, since it can carry no other", async () => {
    const megabyte = `{"n": 9007199254740993, "s": "${"x".repeat(1_048_576)}"}`;
    const rows = Array.from({ length: 35 }, (_, row) => ({
      // Its parse changes nothing, so it has no text and counts for none.
      same: new ServerText(megabyte.replace("9007199254740993", "1")),
      doc: new ServerText(megabyte),
      small: new ServerText(`{"n": ${row + 1}.0000000000000001}`),
    }));
    fake.answer = () => ({
      rows,
      fields: [
        { name: "same", dataTypeID: 3802 },
        { name: "doc", dataTypeID: 3802 },
        { name: "small", dataTypeID: 3802 },
      ],
    });
    const { provider, handle } = await opened();

    const answer = await provider.console.execute(
      handle,
      { statement: "SELECT * FROM docs", page: { unlimited: true } },
      callContext(),
    );

    const texts = await textsOf(answer.results[0]);
    const placesOf = (column: number) => texts.filter((text) => text.column === column).map(({ row }) => row);
    // A page holds the document and its text, so 16 of each pass the 32 MiB. The text that passes them is listed, so
    // the host finds that its page passes them too.
    expect(placesOf(1)).toEqual(Array.from({ length: 16 }, (_, row) => row));
    // The columns count together: the cell read after that text has none.
    expect(placesOf(2)).toEqual(Array.from({ length: 15 }, (_, row) => row));
    expect(texts.filter((text) => text.column === 1 && text.text !== megabyte)).toEqual([]);
  });

  test("a document nested too deep to be written as JSON fails the page it is on and not the statement", async () => {
    const deep = `${"[".repeat(100_000)}9007199254740993${"]".repeat(100_000)}`;
    fake.answer = () => ({
      rows: [{ doc: new ServerText(deep) }],
      fields: [{ name: "doc", dataTypeID: 3802 }],
    });
    const { provider, handle } = await opened();

    const answer = await provider.console.execute(
      handle,
      { statement: "SELECT doc FROM docs", page: { unlimited: true } },
      callContext(),
    );

    expect(await textsOf(answer.results[0])).toEqual([{ row: 0, column: 0, text: deep }]);
  });

  test("a result none of whose documents holds a changed number lists no text", async () => {
    const typed: Record<string, readonly [oid: number, text: string, value: unknown]> = {
      // Every number of these is the server's.
      same: [
        3802,
        '{"a": 1, "b": 19.90, "c": 1e2, "d": 9007199254740991, "s": "0.33333333333333333333"}',
        { a: 1, b: 19.9, c: 100, d: 9007199254740991, s: "0.33333333333333333333" },
      ],
      // A document that is one number, a JSON null and an array's elements are no parsed document of their own cell.
      number: [3802, "9007199254740993", "9007199254740993"],
      decimal: [3802, "0.33333333333333333333", 1 / 3],
      none: [114, "null", "null"],
      array: [3807, '{"{\\"n\\": 9007199254740993}"}', [{ n: "9007199254740993" }]],
      instant: [1184, "2026-12-17 10:00:00+00", new Date("2026-12-17T10:00:00Z")],
      // A binary cursor's cell is no text of a document, and stays as the driver reads it.
      binary: [114, '{"n": 9007199254740993}', '{"n": 9007199254740993}'],
    };
    const row = Object.fromEntries(Object.entries(typed).map(([name, [, text]]) => [name, new ServerText(text)]));
    const fields = Object.entries(typed).map(([name, [dataTypeID]]) =>
      name === "binary" ? { name, dataTypeID, format: "binary" } : { name, dataTypeID },
    );
    fake.answer = () => ({ rows: [row], fields });
    const { provider, handle } = await opened();

    const answer = await provider.console.execute(
      handle,
      { statement: "SELECT * FROM docs", page: { unlimited: true } },
      callContext(),
    );

    expect(answer.results.map((result) => "jsonTexts" in result)).toEqual([false]);
    expect((await resultsOf(answer))[0]?.rows).toEqual([
      Object.fromEntries(Object.entries(typed).map(([name, [, , value]]) => [name, value])),
    ]);
  });

  test("the notices the server sent while a statement ran are its warnings, with their code and severity", async () => {
    const { provider, handle } = await opened();
    fake.statementNotices = [{ message: 'table "t" does not exist, skipping', code: "00000", severity: "NOTICE" }];

    const answer = await provider.console.execute(
      handle,
      { statement: "DROP TABLE IF EXISTS t", page: { unlimited: true } },
      callContext(),
    );

    expect(answer.warnings).toEqual([
      { message: 'table "t" does not exist, skipping', code: "00000", severity: "NOTICE" },
    ]);
  });

  test("the statement is sent as written, since Studio writes the page, and a non-zero offset is refused before it is sent", async () => {
    const { provider, handle } = await opened();

    const first = await provider.console.execute(
      handle,
      { statement: "SELECT 1 AS one LIMIT 51 OFFSET 0", page: { limit: 50, offset: 0 } },
      callContext(),
    );
    const refused = await rejection(
      provider.console.execute(
        handle,
        { statement: "SELECT 1 AS one", page: { limit: 50, offset: 50 } },
        callContext(),
      ),
    );

    expect(first.pageApplied).toBe(false);
    expect(refused).toBeInstanceOf(Error);
    expect(statementsSent().map((sent) => sent.sql)).toEqual(["SELECT 1 AS one LIMIT 51 OFFSET 0"]);
  });

  test("a statement's failure is a query refusal carrying the server's sentence", async () => {
    fake.answer = () => ({ fails: serverError('relation "nope" does not exist', "42P01") });
    const { provider, handle } = await opened();

    const refused = refusalOf(
      await rejection(
        provider.console.execute(handle, { statement: "SELECT * FROM nope", page: { unlimited: true } }, callContext()),
      ),
    );

    expect(refused.kind).toBe("query");
    expect(refused.message).toContain('relation "nope" does not exist');
  });

  test("cancel stops the run its id names and answers true, and an id that names no run answers false", async () => {
    fake.answer = (sql) => (sql === "SELECT pg_sleep(30)" ? "hold" : { rows: [] });
    const { provider, handle } = await opened();

    const running = rejection(
      provider.console.execute(
        handle,
        { statement: "SELECT pg_sleep(30)", runId: "run-1", page: { unlimited: true } },
        callContext(),
      ),
    );
    await fake.held;
    const answer = await provider.console.cancel?.(handle, { runId: "run-1" }, callContext());
    const other = await provider.console.cancel?.(handle, { runId: "run-2" }, callContext());

    expect(answer).toEqual({ cancelled: true });
    expect(other).toEqual({ cancelled: false });
    expect(refusalOf(await running)).toMatchObject({ kind: "cancelled", message: "Query was cancelled" });
  });

  test("the end of a scope rolls back the transaction a statement of that scope left open, once", async () => {
    const { provider, handle } = await opened();
    await provider.console.execute(
      handle,
      { statement: "BEGIN", scope: "call-1", page: { unlimited: true } },
      callContext(),
    );

    const first = await provider.console.endScope?.(handle, { scope: "call-1" }, callContext());
    const again = await provider.console.endScope?.(handle, { scope: "call-1" }, callContext());
    const unrelated = await provider.console.endScope?.(handle, { scope: "call-2" }, callContext());

    expect(first).toEqual({ openTransaction: "rolled-back" });
    expect(again).toEqual({ openTransaction: "none" });
    expect(unrelated).toEqual({ openTransaction: "none" });
    expect(fake.sent.filter((sent) => sent.sql === "ROLLBACK").length).toBeGreaterThan(0);
  });
});

describe("console transaction", () => {
  test("begin, a statement inside it, and commit, each answering the session state", async () => {
    const { provider, handle } = await opened();

    const begun = await provider.console.transaction?.(handle, { action: "begin" }, callContext());
    const inside = await provider.console.execute(
      handle,
      { statement: "UPDATE app.customers SET name = 'Ada'", transaction: true, page: { unlimited: true } },
      callContext(),
    );
    const state = await provider.console.transaction?.(handle, { action: "state" }, callContext());
    const committed = await provider.console.transaction?.(handle, { action: "commit" }, callContext());

    expect(begun).toEqual({ sessionState: "in-transaction" });
    expect(inside.sessionState).toBe("in-transaction");
    expect(state).toEqual({ sessionState: "in-transaction" });
    expect(committed).toEqual({ sessionState: "not-in-transaction" });
    const onTransaction = fake.sent.filter((sent) =>
      ["BEGIN", "UPDATE app.customers SET name = 'Ada'", "COMMIT"].includes(sent.sql),
    );
    expect(new Set(onTransaction.map((sent) => sent.client)).size).toBe(1);
  });

  test("a rollback ends the transaction, and a commit with none open is refused", async () => {
    const { provider, handle } = await opened();
    await provider.console.transaction?.(handle, { action: "begin" }, callContext());

    const rolledBack = await provider.console.transaction?.(handle, { action: "rollback" }, callContext());
    const refused = refusalOf(
      await rejection(provider.console.transaction?.(handle, { action: "commit" }, callContext())),
    );

    expect(rolledBack).toEqual({ sessionState: "not-in-transaction" });
    expect(refused.message).toContain("No active transaction");
  });

  test("close rolls back a transaction still open and ends the pool", async () => {
    const { provider, handle } = await opened();
    await provider.console.transaction?.(handle, { action: "begin" }, callContext());

    await provider.close(handle, callContext());

    expect(fake.sent.at(-1)?.sql).toBe("ROLLBACK");
    expect(fake.pools.every((pool) => pool.ended)).toBe(true);
  });
});

describe("the agent's read-only execute", () => {
  test("a read runs inside BEGIN READ ONLY under the deadline's timeout, is rolled back, and answers within its budget", async () => {
    fake.answer = (sql) => (sql === "SELECT id FROM app.orders" ? { rows: [{ id: 1 }, { id: 2 }] } : { rows: [] });
    const { provider, handle } = await opened(AGENT_STATEMENTS);

    const answer = await provider.console.execute(
      handle,
      {
        statement: "SELECT id FROM app.orders",
        page: { unlimited: true },
        readOnly: { budget: { maxRows: 10, maxBytes: 1_000 } },
      },
      callContext(),
    );

    const [result] = await resultsOf(answer);
    expect(result?.rows).toEqual([{ id: 1 }, { id: 2 }]);
    const sent = fake.sent.map((one) => one.sql);
    const begin = sent.indexOf("BEGIN READ ONLY");
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(sent[begin + 1]).toMatch(/^SET LOCAL statement_timeout = \d+$/);
    expect(sent.slice(begin + 2)).toEqual([
      AGENT_FUNCTIONS_SQL,
      "SELECT id FROM app.orders",
      "ROLLBACK",
      "DISCARD ALL",
    ]);
  });

  test("a read that names a function that may act outside it is refused before it is sent", async () => {
    fake.catalogFunctions = [
      { schema: "pg_catalog", name: "pg_notify", volatile: true, definer: false, trusted: false, extension: null },
    ];
    const { provider, handle } = await opened(AGENT_STATEMENTS);
    const statement = "SELECT pg_notify('a', 'b')";

    const thrown = await rejection(
      provider.console.execute(
        handle,
        { statement, page: { unlimited: true }, readOnly: { budget: { maxRows: 2, maxBytes: 1_000 } } },
        callContext(),
      ),
    );

    expect(refusalOf(thrown).kind).toBe("refused-before-send");
    expect(refusalOf(thrown).message).toContain("pg_catalog.pg_notify");
    expect(fake.sent.map((one) => one.sql)).not.toContain(statement);
  });

  test("a read whose call's deadline passed after the host admitted it is refused as a time budget refusal before it is sent", async () => {
    // The host refuses a call whose deadline has passed before it reaches the package, so this is the implementation
    // itself, met by a deadline that passes between the host's check and the read.
    const impl = implementation();
    const { handle } = await impl.open(openContext(AGENT_STATEMENTS));
    const sentBefore = fake.sent.length;
    const ctx = { ...callContext(), deadline: Date.now() - 1 };

    const refused = refusalOf(
      await rejection(
        impl.console.execute(
          handle,
          {
            statement: "SELECT id FROM app.orders",
            page: { unlimited: true },
            readOnly: { budget: { maxRows: 2, maxBytes: 1_000 } },
          },
          ctx,
        ),
      ),
    );

    expect(refused.kind).toBe("time-budget-refusal");
    expect(fake.sent.length).toBe(sentBefore);
  });

  test("a read past its row budget is refused as a row budget refusal, never cut", async () => {
    fake.answer = () => ({ rows: [{ id: 1 }, { id: 2 }, { id: 3 }] });
    const { provider, handle } = await opened(AGENT_STATEMENTS);

    const refused = refusalOf(
      await rejection(
        provider.console.execute(
          handle,
          {
            statement: "SELECT id FROM app.orders",
            page: { unlimited: true },
            readOnly: { budget: { maxRows: 2, maxBytes: 1_000 } },
          },
          callContext(),
        ),
      ),
    );

    expect(refused.kind).toBe("row-budget-refusal");
  });
});

describe("the position of a statement's fault", () => {
  const STATEMENT = "\n SELECT '😀', n😀 FROM t_pos";
  const page = { unlimited: true } as const;
  const request: ExecuteRequest = { statement: STATEMENT, page };
  const read: ExecuteRequest = { ...request, readOnly: { budget: { maxRows: 10, maxBytes: 1_000 } } };
  /** The server refuses `sql` as it refuses STATEMENT, whose wrong word it counts at character 15, or at byte 18. */
  const refuse = (
    sql: string | RegExp,
    place: { readonly position: string } | { readonly internalPosition: string },
  ) => {
    fake.answer = (sent) =>
      (typeof sql === "string" ? sent === sql : sql.test(sent))
        ? { fails: Object.assign(serverError('column "n😀" does not exist', "42703"), place) }
        : { rows: [] };
  };

  test.each([
    ["a statement", EDITOR, request],
    ["a statement with bound values", EDITOR, { ...request, params: [7] }],
    ["one inside a transaction", EDITOR, { ...request, params: [7], transaction: true as const }],
    ["the agent's read", AGENT_STATEMENTS, read],
  ])("%s the server refuses states where in its own text the fault is", async (_what, policy, sent) => {
    refuse(STATEMENT, { position: "15" });
    const { provider, handle } = await opened(policy);
    if (sent.transaction) await provider.console.transaction?.(handle, { action: "begin" }, callContext());

    const refused = await rejection(provider.console.execute(handle, sent, callContext()));

    expect(refusalOf(refused)).toMatchObject({ kind: "query", message: 'column "n😀" does not exist' });
    expect(STATEMENT.slice(Number(positionOf(refused)) - 1)).toBe("n😀 FROM t_pos");
    expect(statementsSent().map(({ sql, params }) => [sql, params])).toContainEqual([STATEMENT, sent.params]);
  });

  test("each session reads the number as its own database counts: in bytes in a SQL_ASCII one, in characters in any other", async () => {
    const openedIn = (encoding: string) => {
      fake.startupParameters = [
        { parameterName: "client_encoding", parameterValue: "SQL_ASCII" },
        { parameterName: "server_encoding", parameterValue: encoding },
      ];
      return opened();
    };
    const ascii = await openedIn("SQL_ASCII");
    const utf8 = await openedIn("UTF8");
    for (const [{ provider, handle }, position] of [
      [ascii, "18"],
      [utf8, "15"],
    ] as const) {
      refuse(STATEMENT, { position });
      const refused = await rejection(provider.console.execute(handle, request, callContext()));
      expect([position, STATEMENT.slice(Number(positionOf(refused)) - 1)]).toEqual([position, "n😀 FROM t_pos"]);
    }
  });

  test("a fault inside a function's body states none, since the server counts it in the body", async () => {
    refuse("SELECT f()", { internalPosition: "8" });
    const { provider, handle } = await opened();

    const refused = await rejection(provider.console.execute(handle, { statement: "SELECT f()", page }, callContext()));

    expect([refusalOf(refused).kind, positionOf(refused)]).toEqual(["query", undefined]);
  });

  test("a statement the session wrote states none, though the server counts in it: the caller never sent that text", async () => {
    const agent = await opened(AGENT_STATEMENTS);
    refuse(/^SET LOCAL statement_timeout/, { position: "14" });
    const beside = await rejection(agent.provider.console.execute(agent.handle, read, callContext()));
    const editor = await opened();
    refuse(/pg_namespace/, { position: "14" });
    const tree = await rejection(
      editor.provider.objects?.tree?.(editor.handle, { action: "containers" }, callContext()),
    );

    expect([refusalOf(beside).kind, positionOf(beside)]).toEqual(["query", undefined]);
    expect([refusalOf(tree).kind, positionOf(tree)]).toEqual(["query", undefined]);
  });
});

describe("the tree", () => {
  test("the containers are the schemas, the session's own marked, and a table lists under its schema", async () => {
    fake.answer = (sql) => {
      if (sql.includes("AS is_session_default")) {
        return {
          rows: [
            { name: "app", is_session_default: 0 },
            { name: "public", is_session_default: 1 },
          ],
        };
      }
      if (sql.includes("c.relkind") && sql.includes("row_count")) {
        return { rows: [{ name: "orders", row_count: 3, size_bytes: 8192 }] };
      }
      return { rows: [] };
    };
    const { provider, handle } = await opened();

    const containers = await provider.objects?.tree?.(handle, { action: "containers" }, callContext());
    const listed = await provider.objects?.tree?.(
      handle,
      { action: "list", container: ["app"], kind: "table" },
      callContext(),
    );

    expect(containers).toEqual({
      containers: [
        { path: ["app"], name: "app", level: 0, isSessionDefault: false },
        { path: ["public"], name: "public", level: 0, isSessionDefault: true },
      ],
    });
    expect(listed).toMatchObject({ objects: [{ path: ["app", "orders"], name: "orders", kind: "table" }] });
  });

  test("a routine has no columns, indexes or foreign keys, answered without a round trip", async () => {
    const { provider, handle } = await opened();
    const before = fake.sent.length;

    const detail = await provider.objects?.tree?.(
      handle,
      { action: "describe", path: ROUTINE_PATH, kind: "function" },
      callContext(),
    );

    expect(detail).toEqual({ detail: { path: ROUTINE_PATH, columns: [], indexes: [], foreignKeys: [] } });
    expect(fake.sent.length).toBe(before);
  });
});

describe("the source and the routine edit", () => {
  test("a function's source is its definition, regenerated, with the edit offered to its owner", async () => {
    fake.answer = (sql) => (sql.includes("pg_get_functiondef(p.oid) AS definition") ? routineRow() : { rows: [] });
    const { provider, handle } = await opened();

    const document = await provider.objects?.source?.(handle, { path: ROUTINE_PATH, kind: "function" }, callContext());

    expect(document?.parts).toEqual([
      {
        id: "definition",
        label: "Definition",
        text: DEFINITION,
        language: "pgsql",
        form: "complete",
        origin: "regenerated",
        edit: { offered: true },
      },
    ]);
  });

  test("an edit plans a guarded atomic batch whose user segment is the reader's text, reads the same pre-image as current, and applies it", async () => {
    const edited = DEFINITION.replace("SELECT $1", "SELECT $1 + 1");
    fake.answer = (sql) => {
      if (sql.includes("pg_get_functiondef(p.oid) AS definition")) return routineRow();
      if (sql.startsWith("SET LOCAL search_path")) return [{ rows: [] }, { rows: [] }, { rows: [] }, { rows: [] }];
      return { rows: [] };
    };
    fake.grammarRefused.clear();
    const { provider, handle } = await opened();

    const plan = (await provider.objects?.edit?.(
      handle,
      { action: "plan", path: ROUTINE_PATH, kind: "function", partId: "definition", text: edited },
      callContext(),
    )) as EditPlanAnswer;
    if (!plan.built) throw new Error(`the plan was refused: ${plan.refusal.sentence}`);
    const current = await provider.objects?.edit?.(
      handle,
      { action: "current", path: ROUTINE_PATH, kind: "function", partId: "definition" },
      callContext(),
    );
    const apply: EditApplyRequest = {
      action: "apply",
      path: ROUTINE_PATH,
      kind: "function",
      partId: "definition",
      strategy: plan.strategy,
      unit: plan.unit,
      session: plan.session,
      revision: plan.revision,
      consequences: plan.consequences,
    };
    const applied = await provider.objects?.edit?.(handle, apply, callContext());

    expect(plan.strategy).toBe("guarded-atomic-batch");
    expect(plan.preimage).toEqual({ text: DEFINITION, language: "pgsql" });
    expect(plan.revision).toEqual({
      check: "guarded",
      token: definitionMd5,
      basis: "md5(pg_get_functiondef(oid))",
      scope: "server",
    });
    expect(current).toEqual({ current: { text: DEFINITION, language: "pgsql" } });
    expect(applied).toMatchObject({ outcome: "applied", revision: { check: "guarded" } });
    if (plan.unit.medium !== "statement") throw new Error("the plan's unit is no statement");
    const [step] = plan.unit.steps;
    expect(fake.sent.filter((sent) => sent.sql === step.text)).toHaveLength(1);
  });

  test("an edit whose text is the server's definition is refused as a definition refusal, with nothing built", async () => {
    fake.answer = (sql) => (sql.includes("pg_get_functiondef(p.oid) AS definition") ? routineRow() : { rows: [] });
    const { provider, handle } = await opened();

    const plan = await provider.objects?.edit?.(
      handle,
      { action: "plan", path: ROUTINE_PATH, kind: "function", partId: "definition", text: DEFINITION },
      callContext(),
    );

    expect(plan).toEqual({
      built: false,
      refusal: {
        refusal: "definition",
        sentence: "this text is identical to the definition on the server",
        at: { within: "none" },
      },
    });
  });

  test("an apply the guard refuses because the definition moved is a conflict carrying the server's text now", async () => {
    const moved = DEFINITION.replace("SELECT $1", "SELECT $1 * 2");
    let reads = 0;
    fake.answer = (sql) => {
      if (sql.includes("pg_get_functiondef(p.oid) AS definition")) {
        reads += 1;
        // The plan's read, then the apply's re-read once the guard refused.
        return routineRow(reads > 1 ? moved : DEFINITION);
      }
      if (sql.startsWith("SET LOCAL search_path")) {
        return { fails: serverError("libredb: this definition changed since it was read", "LB001") };
      }
      return { rows: [] };
    };
    const { provider, handle } = await opened();
    const plan = (await provider.objects?.edit?.(
      handle,
      {
        action: "plan",
        path: ROUTINE_PATH,
        kind: "function",
        partId: "definition",
        text: DEFINITION.replace("SELECT $1", "SELECT $1 + 1"),
      },
      callContext(),
    )) as EditPlanAnswer;
    if (!plan.built) throw new Error("the plan was refused");

    const applied = await provider.objects?.edit?.(
      handle,
      {
        action: "apply",
        path: ROUTINE_PATH,
        kind: "function",
        partId: "definition",
        strategy: plan.strategy,
        unit: plan.unit,
        session: plan.session,
        revision: plan.revision,
        consequences: plan.consequences,
      },
      callContext(),
    );

    expect(applied).toEqual({
      outcome: "conflict",
      conflict: "object-changed",
      current: { text: moved, language: "pgsql" },
    });
  });
});

describe("the place of a fault in a routine edit", () => {
  /** How a server counts a text: in characters, or in bytes where its database is SQL_ASCII. */
  const COUNTS = {
    UTF8: (text: string) => [...text].length,
    SQL_ASCII: (text: string) => Buffer.byteLength(text),
  };

  /**
   * Where the preview and the apply of `text` point, where the server refuses each right after `before`, the part of
   * the text it was sent that stands before the fault. A real server's preview reads the grammar alone and lets these
   * texts through: its refusal here stands for any fault the grammar finds, which the server counts the same way.
   */
  async function places(
    text: string,
    before: (sent: string) => string,
    { encoding = "UTF8" as keyof typeof COUNTS, path = ROUTINE_PATH, definition = DEFINITION } = {},
  ): Promise<EditPosition[]> {
    const address = { path, kind: "function", partId: "definition" };
    const refusing = (sent: string, code: string) =>
      Object.assign(serverError("the server's words", code), { position: String(COUNTS[encoding](before(sent)) + 1) });
    fake.startupParameters = [{ parameterName: "server_encoding", parameterValue: encoding }];
    fake.answer = (sql) => {
      if (sql.includes("pg_get_functiondef(p.oid) AS definition")) return routineRow(definition);
      return sql.startsWith("SET LOCAL search_path") ? { fails: refusing(sql, "42703") } : { rows: [] };
    };
    const { provider, handle } = await opened();
    const preview = async () =>
      (await provider.objects?.edit?.(handle, { action: "plan", ...address, text }, callContext())) as EditPlanAnswer;

    fake.abortedErrors.set(text, refusing(text, "42601"));
    const refused = await preview();
    fake.abortedErrors.clear();
    const plan = await preview();
    if (refused.built || !plan.built) throw new Error("the server's answer to the preview was not read");
    const { strategy, unit, session, revision, consequences } = plan;
    const applied = (await provider.objects?.edit?.(
      handle,
      { action: "apply", ...address, strategy, unit, session, revision, consequences },
      callContext(),
    )) as EditApplyAnswer;
    if (applied.outcome !== "refused") throw new Error(`the apply answered ${applied.outcome}`);
    return [refused.refusal.at, applied.refusal.at];
  }

  const beforeNocol = (sent: string) => sent.slice(0, sent.indexOf("nocol"));

  /** What the text holds at a place, to the end of its line, as an editor counts a line and a column. */
  const read = (text: string, at: EditPosition) =>
    at.within === "user" ? text.split("\n")[at.line - 1]?.slice(at.column - 1) : at.within;

  test.each([
    ["an emoji on its line, and before one on the next", "SELECT '👋', nocol\n-- 🎉", "UTF8"],
    ["emoji on the line above", "SELECT '👋🎉😀',\nnocol", "UTF8"],
    ["a letter outside ASCII on its line, in a SQL_ASCII database", "SELECT 'ş', nocol", "SQL_ASCII"],
    ["letters outside ASCII on the line above, in a SQL_ASCII database", "-- 日本語\nSELECT nocol", "SQL_ASCII"],
  ] as const)(
    "after %s, the preview and the apply point at the word the server refused",
    async (_what, body, encoding) => {
      const text = DEFINITION.replace("SELECT $1", `\n${body}\n`);

      const found = await places(text, beforeNocol, { encoding });

      expect(found.map((at) => read(text, at))).toEqual(["nocol", "nocol"]);
    },
  );

  test.each(["UTF8", "SQL_ASCII"] as const)(
    "in a %s database, an emoji in the schema's name moves neither, though the text around the edit holds the name too",
    async (encoding) => {
      const definition = DEFINITION.replace("app.", '"off_👋".');
      const text = definition.replace("SELECT $1", "\nSELECT nocol\n");
      const path = ["off_👋", "order_total(integer)"];

      const found = await places(text, beforeNocol, { encoding, path, definition });

      expect(found.map((at) => read(text, at))).toEqual(["nocol", "nocol"]);
    },
  );

  test.each([
    ["the end of the text", (sent: string) => sent],
    ["a number past it", (sent: string) => `${sent} `],
  ])("%s is outside the reader's text, with an emoji before it too", async (_what, before) => {
    const text = DEFINITION.replace("SELECT $1", "SELECT '👋🎉😀'");

    const found = await places(text, before);

    expect(found).toEqual([{ within: "outside" }, { within: "outside" }]);
  });
});

describe("health, monitoring and maintenance", () => {
  test("health answers the connections and the size the server counted, and its empty statistics", async () => {
    fake.answer = (sql) => {
      if (sql === "SELECT count(*) FROM pg_stat_activity") return { rows: [{ count: "3" }] };
      if (sql === "SELECT pg_size_pretty(pg_database_size($1))") return { rows: [{ pg_size_pretty: "8 MB" }] };
      if (sql.includes("to_regclass('pg_stat_statements')")) return { rows: [{ present: true }] };
      return { rows: [] };
    };
    const { provider, handle } = await opened();

    const health = await provider.health(handle, callContext());

    expect(health).toMatchObject({ activeConnections: 3, databaseSize: "8 MB", slowQueries: [], activeSessions: [] });
  });

  test("health on a server with no statistics catalog leaves the connection count out rather than answering one", async () => {
    // Materialize's and RisingWave's answer: every statistics read refused (#38680), so the count is not measured.
    fake.answer = (sql) =>
      sql.includes("pg_stat") || sql.includes("pg_size_pretty")
        ? { fails: serverError('relation "pg_stat_activity" does not exist', "42P01") }
        : { rows: [] };
    const { provider, handle } = await opened();

    const health = await provider.health(handle, callContext());

    expect(health).not.toHaveProperty("activeConnections");
    expect(health.databaseSize).toBe("N/A");
  });

  test("each of the seven panels answers in its own member on a server that answers its version and no statistics", async () => {
    fake.answer = (sql) =>
      sql.includes("version()")
        ? { rows: [{ version: "PostgreSQL 18.4 (Debian 18.4-1.pgdg13+1) on x86_64-pc-linux-gnu, compiled by gcc" }] }
        : { rows: [] };
    const { provider, handle } = await opened();
    const panels = [
      "overview",
      "performance",
      "slowQueries",
      "activeSessions",
      "tables",
      "indexes",
      "storage",
    ] as const;

    const answers = [];
    for (const panel of panels) {
      const request = panel === "slowQueries" || panel === "activeSessions" ? { panel, limit: 10 } : { panel };
      // oxlint-disable-next-line no-await-in-loop -- one panel at a time, as the dashboard asks for them in order.
      answers.push(await provider.monitoring?.panel?.(handle, request as never, callContext()));
    }

    expect(answers.map((answer) => Object.keys(answer ?? {}))).toEqual(panels.map((panel) => [panel]));
  });

  // A session over a local socket has no client address, and one that waits on nothing no wait event: the engine
  // answers each NULL. The panel answered such a member as `undefined`, which does not cross to Studio as it was
  // handed, so the transport refused the whole answer.
  test("the active sessions panel leaves out what the engine answered NULL, so the answer crosses as it is", async () => {
    fake.answer = (sql) =>
      sql.includes("wait_event_type") && sql.includes("clock_timestamp()")
        ? {
            rows: [
              {
                pid: 101,
                user: "app",
                database: "postgres",
                application_name: null,
                client_addr: null,
                state: "active",
                query: "SELECT 1",
                query_start: null,
                wait_event_type: null,
                wait_event: null,
                blocked: false,
                duration: "N/A",
                duration_ms: "0",
              },
            ],
          }
        : { rows: [] };
    const { provider, handle } = await opened();

    const answer = await provider.monitoring?.panel?.(
      handle,
      { panel: "activeSessions", limit: 10 } as never,
      callContext(),
    );

    expect(answer).toEqual({
      activeSessions: [
        {
          pid: 101,
          user: "app",
          database: "postgres",
          state: "active",
          activity: "active",
          query: "SELECT 1",
          duration: "N/A",
          durationMs: 0,
          blocked: false,
        },
      ],
    } as never);
  });

  test("a session's sender crosses as the package read it, and a session without one crosses without the member", async () => {
    const row = (pid: number, query: string) => ({
      pid,
      user: "app",
      database: "postgres",
      state: "active",
      query,
      blocked: false,
      duration: "1s",
      duration_ms: "1000",
    });
    fake.answer = (sql) =>
      sql.includes("wait_event_type") && sql.includes("clock_timestamp()")
        ? { rows: [row(101, "SELECT 1 /*application='shop',route='%2Forders'*/"), row(102, "SELECT 2")] }
        : { rows: [] };
    const { provider, handle } = await opened();

    const answer = (await provider.monitoring?.panel?.(
      handle,
      { panel: "activeSessions", limit: 10 } as never,
      callContext(),
    )) as { activeSessions: readonly ActiveSessionDetails[] };

    expect(answer.activeSessions.map(({ query, sender }) => [query, sender])).toEqual([
      [
        "SELECT 1",
        {
          name: "shop",
          part: "/orders",
          tags: [
            { key: "application", value: "shop" },
            { key: "route", value: "/orders" },
          ],
        },
      ],
      ["SELECT 2", undefined],
    ]);
    expect(answer.activeSessions.map((session) => "sender" in session)).toEqual([true, false]);
  });

  test("pool statistics count the pool's clients and name its configured ceiling", async () => {
    const { provider, handle } = await opened();

    const stats = await provider.monitoring?.poolStats?.(handle, callContext());

    expect(stats).toEqual({ total: 1, idle: 1, active: 0, waiting: 0, max: 10 });
  });

  test("a vacuum of one table runs VACUUM ANALYZE on its quoted name and reports success", async () => {
    const { provider, handle } = await opened();

    const answer = await provider.maintenance?.run?.(
      handle,
      { operation: "vacuum", target: "orders", container: "app" },
      callContext(),
    );

    expect(answer).toMatchObject({ success: true });
    expect(statementsSent().map((sent) => sent.sql)).toContain('VACUUM ANALYZE "app"."orders"');
  });
});

describe("the Test Connection check", () => {
  test("a server's caution while the session opened is answered as a caution, its greeting left out", async () => {
    const database = `nosuchdb_${randomUUID().slice(0, 8)}`;
    fake.startupNotices = [
      { message: "greeting", code: "00000", severity: "NOTICE" },
      { message: `session database "${database}" does not exist`, code: "MZ004", severity: "WARNING" },
    ];
    const { provider, handle } = await opened();

    const answer = await provider.testConnection?.check?.(handle, callContext());

    expect(answer).toEqual({ cautions: [{ text: `session database "${database}" does not exist` }] });
  });

  test("a caution's line break is written escaped, since a caution holds no control character", async () => {
    fake.startupNotices = [{ message: "first line\nsecond line", code: "01000", severity: "WARNING" }];
    const { provider, handle } = await opened();

    const answer = await provider.testConnection?.check?.(handle, callContext());

    expect(answer).toEqual({ cautions: [{ text: "first line\\u000asecond line" }] });
  });

  test("past sixteen cautions the rest are counted in one last caution, and a caution past its bound is cut and marked", async () => {
    fake.startupNotices = [
      { message: "x".repeat(5_000), code: "01000", severity: "WARNING" },
      ...Array.from({ length: 19 }, (_, index) => ({
        message: `caution ${index}`,
        code: "01000",
        severity: "WARNING",
      })),
    ];
    const { provider, handle } = await opened();

    const answer = await provider.testConnection?.check?.(handle, callContext());

    const texts = answer?.cautions.map((caution) => caution.text) ?? [];
    expect(texts).toHaveLength(16);
    expect(texts[0]).toBe(`${"x".repeat(4_093)}...`);
    expect(texts[14]).toBe("caution 13");
    expect(texts[15]).toBe("5 more notices not shown");
  });

  test("a server that cautioned nothing answers no caution", async () => {
    const { provider, handle } = await opened();

    expect(await provider.testConnection?.check?.(handle, callContext())).toEqual({ cautions: [] });
  });
});
