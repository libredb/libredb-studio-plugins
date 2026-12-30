/**
 * The whole record as Studio's host reaches it, over a server that replays what Manticore was captured to answer and
 * answers what a test scripts: the open, a run with its page, the gate before it, a cancel, the tree and the panels.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setTimeout as pause } from "node:timers/promises";
import type { ExecuteRequest } from "@libredb/provider-sdk/calls";
import type { ServedHandle } from "@libredb/provider-sdk/testing";
import { captured, capturedAnswers, VERSIONS } from "../helpers/captures";
import { BASIC, PASSWORD } from "../helpers/credentials";
import {
  DENIED,
  errorAnswer,
  type FakeServer,
  fakeServer,
  meta,
  set,
  sets,
  table,
  VERSION,
  written,
} from "../helpers/fake-server";
import { callContext, openContext, type Opening, readAll, refusalOf, served } from "../helpers/served";

const record = served();
let server: FakeServer;
const handles: ServedHandle[] = [];

beforeEach(async () => {
  server = await fakeServer();
});
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => record.close(handle, callContext())));
  await server.close();
});

async function open(opening: Opening = {}): Promise<ServedHandle> {
  const { handle } = await record.open(openContext(server.port, opening));
  handles.push(handle);
  return handle;
}
const guarded = () => open({ policy: { refuseWrites: true } });
const run = (handle: ServedHandle, statement: string, more: Partial<ExecuteRequest> = {}) =>
  record.console.execute(
    handle,
    { statement, page: { limit: 100, offset: 0 }, ...more } as ExecuteRequest,
    callContext(),
  );

describe.each(VERSIONS)("Manticore %s", (version) => {
  beforeEach(() => {
    const own = [VERSION, "SELECT CONNECTION_ID()"];
    for (const [sql, answer] of Object.entries(capturedAnswers(version))) {
      if (sql !== own[1]) server.answers.set(sql, answer);
    }
  });

  test("opens, and answers its health, tree, sources, panels and cautions", async () => {
    const handle = await open();
    expect((await record.health(handle, callContext())).description).toBe(`Manticore ${version}`);
    const tree = (request: object) => record.objects?.tree?.(handle, request as never, callContext());
    expect(await tree({ action: "containers" })).toEqual({ containers: [] });
    expect(await tree({ action: "count", container: [] })).toMatchObject({ counts: { percolate: { count: 1 } } });
    expect(await tree({ action: "list", container: [], kind: "distributed" })).toMatchObject({
      objects: [{ name: "every" }],
    });
    expect(await tree({ action: "describe", path: ["rules"], kind: "percolate" })).toMatchObject({
      detail: { columns: [{ name: "id" }, { name: "title" }, { name: "n" }] },
    });
    expect(await tree({ action: "describeMany", container: [], kind: "percolate" })).toMatchObject({ details: [{}] });
    const source = await record.objects?.source?.(handle, { path: ["types"], kind: "table" }, callContext());
    expect(source?.parts.map(({ id }) => id)).toEqual(["definition"]);
    const panel = (request: object) => record.monitoring?.panel?.(handle, request as never, callContext());
    expect(await panel({ panel: "overview" })).toMatchObject({ overview: { version } });
    expect(await panel({ panel: "activeSessions", limit: 50 })).toEqual({ activeSessions: [] });
    expect((await refusalOf(panel({ panel: "storage" }))).message).not.toBe("");
    expect((await record.testConnection?.check?.(handle, callContext()))?.cautions?.map(({ id }) => id)).toEqual([
      "sign-in-ignored",
    ]);
  });

  test("runs a search on a read-only connection with exact values, and refuses a write unsent", async () => {
    const handle = await guarded();
    const answer = await run(handle, "SELECT * FROM types ORDER BY id ASC");
    expect(answer.pageApplied).toBe(true);
    const { rows } = await readAll(answer);
    expect(rows[0]).toContain("9007199254740993");
    expect(rows[2]?.[0]).toBe("9223372036854775807");
    expect(await refusalOf(run(handle, "DROP TABLE types"))).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
      message:
        "DROP is not a read this package knows, and this connection is read-only: turn off Read-only in its settings to run it. Nothing was sent.",
    });
    expect(server.sent()).toEqual([captured(version, "SELECT * FROM types").sql]);
  });
});

describe("an open", () => {
  test("is refused for a wrong password, without it in the refusal, and leaves no socket", async () => {
    server.answers.set(VERSION, errorAnswer(`Access denied ${BASIC} ${PASSWORD}`, 401));
    const { kind, message } = await refusalOf(record.open(openContext(server.port)));
    expect(kind).toBe("authentication");
    expect(message).not.toContain(PASSWORD);
    await pause(30);
    expect(server.sockets.open).toBe(0);
  });

  test("is refused where another server answers, where the user may not read, and without the egress service", async () => {
    server.answers.set(VERSION, { body: '{"hello":"world"}' });
    expect((await refusalOf(record.open(openContext(server.port)))).kind).toBe("connection");
    await pause(30);
    expect(server.sockets.open).toBe(0);
    server.answers.set(VERSION, DENIED);
    expect((await refusalOf(record.open(openContext(server.port)))).kind).toBe("permission");
    const before = server.requests.length;
    expect((await refusalOf(record.open(openContext(server.port, { egress: null })))).kind).toBe("config");
    expect(server.requests).toHaveLength(before);
  });

  test("a read-only connection stays one whichever part of the policy says so", async () => {
    const handle = await open({ policy: { readOnly: true, sendsStatements: false } });
    expect((await refusalOf(run(handle, "DELETE FROM t WHERE id=1"))).kind).toBe("refused-before-send");
  });
});

test("a facet is a second result, and a write tells how many rows it changed", async () => {
  server.answers.set(
    "SELECT id FROM t  LIMIT 0,100 FACET n;SHOW META",
    sets(set(["id:long"], [[1]]), set(["n:long", "count(*):long"], [[5, 1]]), meta(1)),
  );
  server.answers.set("DELETE FROM t WHERE id=1", written(1));
  const handle = await open();
  expect((await run(handle, "SELECT id FROM t FACET n")).results).toHaveLength(2);
  const { results, executionTimeMs } = await run(handle, "DELETE FROM t WHERE id=1");
  expect(results.map(({ rowCount }) => rowCount)).toEqual([1]);
  expect(executionTimeMs).toBeGreaterThanOrEqual(0);
});

test("a cancel ends a search by the number of its connection", async () => {
  let end = (): void => undefined;
  const searched = Promise.withResolvers<number>();
  server.answers.set("SELECT id FROM t LIMIT 0,100;SHOW META", ({ connection }, response) => {
    searched.resolve(connection);
    end = () => void response.end(sets(set(["id:long"], [[1]]), meta(1)).body);
    return undefined;
  });
  server.answers.set("KILL", () => {
    setTimeout(end, 5);
    return written();
  });
  const handle = await open();
  const running = refusalOf(run(handle, "SELECT id FROM t", { runId: "a" }));
  const connection = await searched.promise;
  expect(await record.console.cancel?.(handle, { runId: "a" }, callContext())).toEqual({ cancelled: true });
  expect(await running).toMatchObject({ kind: "cancelled", message: "The statement was cancelled." });
  expect(server.sent().at(-1)).toBe(`KILL ${connection}`);
  expect(await record.console.cancel?.(handle, { runId: "a" }, callContext())).toEqual({ cancelled: false });
});

test("an internal table is opened by no way there is, on either kind of connection", async () => {
  const text = "LibreDB Studio does not open the server's internal tables.";
  for (const handle of [await open(), await guarded()]) {
    const before = server.requests.length;
    const path = ["t.@name"];
    const ways: readonly (Promise<unknown> | undefined)[] = [
      run(handle, "SELECT * FROM t.@name"),
      run(handle, "DESC `t` /* x */ . `@name`"),
    ];
    // oxlint-disable-next-line no-await-in-loop -- one connection after the other.
    for (const way of ways) expect(await refusalOf(way)).toMatchObject({ kind: "refused-before-send", message: text });
    for (const way of [
      record.objects?.tree?.(handle, { action: "describe", path, kind: "table" } as never, callContext()),
      record.objects?.source?.(handle, { path, kind: "table" }, callContext()),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await refusalOf(way)).kind).toBe("refused-before-send");
    }
    expect(server.requests).toHaveLength(before);
  }
});

test("the answers to one call are bounded together", async () => {
  const long = "x".repeat(6 * 1_048_576);
  server.answers.set(
    "SHOW TABLES",
    table(
      ["Table", "Type"],
      Array.from({ length: 12 }, (_, at) => [`t${at}`, "rt"]),
    ),
  );
  server.answers.set("*", ({ sql }) =>
    sql.startsWith("DESC")
      ? sets(set(["Field", "Type", "Properties"], [["a", "uint", ""]], { warning: long }))
      : table(["Name", "Type", "Enabled", "Percent:long"]),
  );
  const answer = await record.objects?.tree?.(
    await open(),
    { action: "describeMany", container: [], kind: "table" } as never,
    callContext(),
  );
  expect(answer).toMatchObject({ truncated: { reason: expect.stringContaining("larger than 32 MiB together") } });
});
