/**
 * The record as Studio's host calls it, over real sockets to the scripted server: the open and what it refuses, the
 * editor, the tree, the panels and the close. What only the user may do, run a statement, is counted.
 */
import type { TreeRequest } from "@libredb/provider-sdk/calls";
import type { ServedHandle } from "@libredb/provider-sdk/testing";
import { afterEach, describe, expect, test } from "bun:test";
import { PASSWORD, PASSWORD_FIELDS, TOKEN, TOKEN_FIELDS } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import {
  column,
  type DremioOptions,
  type FakeDremio,
  fakeDremio,
  type FakeEntry,
  refusal as refusedWith,
  type,
} from "../helpers/fake-dremio";
import { callContext, openContext, type Opening, refusalOf, rowsOf, served } from "../helpers/served";
import { counted, NUMBERS, numbers } from "../helpers/statements";

const CATALOG: readonly FakeEntry[] = [
  { path: ["lake"], type: "CONTAINER", containerType: "SOURCE" },
  { path: ["lake", "sales"], type: "CONTAINER", containerType: "FOLDER" },
  { path: ["lake", "sales", "eu.north"], type: "CONTAINER", containerType: "FOLDER" },
  {
    path: ["lake", "sales", "eu.north", "orders"],
    type: "DATASET",
    datasetType: "PROMOTED",
    fields: [{ name: "id", type: type("BIGINT"), isPartitioned: true }],
  },
  { path: ["Business"], type: "CONTAINER", containerType: "SPACE" },
  { path: ["Business", "v"], type: "DATASET", datasetType: "VIRTUAL", sql: "SELECT 1" },
];

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- each session before its server.
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

interface Connected {
  readonly server: FakeDremio;
  readonly record: ReturnType<typeof served>;
  readonly handle: ServedHandle;
  readonly serverVersion: string | undefined;
}

async function connected(options: DremioOptions = {}, opening: Opening = {}): Promise<Connected> {
  const server = await fakeDremio({ catalog: CATALOG, ...options });
  const record = served(server.port);
  const { handle, serverVersion } = await record.open(openContext(opening));
  cleanups.push(
    () => record.close(handle, callContext()),
    () => server.close(),
  );
  return { server, record, handle, serverVersion };
}
const page = { limit: 50, offset: 0 };

describe("the open", () => {
  test("signs in, reads the top level and the version, and dials through the egress service alone", async () => {
    const egress = passThroughEgress();
    const { server, serverVersion } = await connected({}, { egress });
    expect(serverVersion).toBe("Dremio 26.0.5-202501010000000000-abcdef01");
    expect(server.asked()).toEqual(["login", "top", "info"]);
    expect(egress.asked).toEqual(Array(egress.asked.length).fill("127.0.0.1"));
    expect(egress.asked.length).toBeGreaterThanOrEqual(server.sockets.dialled);
  });

  test("with a token signs in with it", async () => {
    const { server } = await connected({}, { connection: { ...TOKEN_FIELDS, user: "" } });
    expect(server.asked()).toEqual(["top", "info"]);
    expect(server.requests[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  test("refuses a wrong password, and leaves no login and no socket behind", async () => {
    const server = await fakeDremio();
    cleanups.push(() => server.close());
    const wrong = served(server.port).open(openContext({ connection: { ...PASSWORD_FIELDS, password: "another" } }));
    expect(await refusalOf(wrong)).toEqual({
      kind: "authentication",
      message: "Dremio refused the user or the password. A user of a single sign-on needs an access token.",
    });
    const shut = await fakeDremio({
      interrupt: ({ operation }) => (operation === "top" ? refusedWith(500, "away") : undefined),
    });
    cleanups.push(() => shut.close());
    expect((await refusalOf(served(shut.port).open(openContext()))).kind).toBe("connection");
    expect(shut.asked()).toEqual(["login", "top", "logout"]);
    expect(shut.logins.size).toBe(0);
    await Bun.sleep(50);
    expect([server.sockets.open, shut.sockets.open]).toEqual([0, 0]);
  });

  test("without an egress service or with an address of Dremio Cloud dials nothing", async () => {
    const server = await fakeDremio();
    cleanups.push(() => server.close());
    const record = served(server.port);
    expect((await refusalOf(record.open(openContext({ egress: null })))).kind).toBe("config");
    const cloud = openContext({ connection: { ...PASSWORD_FIELDS, host: "api.dremio.cloud" } });
    expect((await refusalOf(record.open(cloud))).message).toContain("Dremio Cloud");
    expect(server.sockets.dialled).toBe(0);
  });
});

describe("the editor", () => {
  test("runs a statement and reads its rows", async () => {
    const { record, handle } = await connected({
      script: () => ({
        columns: [column("n", "BIGINT"), column("d", "DECIMAL", { precision: 38, scale: 2 }), column("l", "LIST")],
        rows: ['{"n":9223372036854775807,"d":1.10,"l":[1.50,{"a":null}]}', '{"n":1,"d":null,"l":null}'],
      }),
    });
    const answer = await record.console!.execute(handle, { statement: "SELECT 1", page }, callContext());
    expect(answer).toMatchObject({ warnings: [], pageApplied: true });
    expect(answer.executionTimeMs).toBeGreaterThanOrEqual(0);
    expect(answer.results[0]?.rowCount).toBe(2);
    expect(await rowsOf(answer)).toEqual([
      { n: "9223372036854775807", d: "1.10", l: '[1.50,{"a":null}]' },
      { n: 1, d: null, l: null },
    ]);
  });

  test("on a read-only connection sends no write, however the connection came to be one", async () => {
    for (const policy of [{ readOnly: true, sendsStatements: false }, { refuseWrites: true }]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const { record, handle, server } = await connected({ script: () => counted("Rows Deleted", 1) }, { policy });
      const write = record.console!.execute(handle, { statement: "DELETE FROM t", page }, callContext());
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await refusalOf(write)).toEqual({
        kind: "refused-before-send",
        outcome: "not-sent",
        message:
          "This statement is not one this package can tell is a read, and this connection is read-only. Nothing was sent.",
      });
      expect(server.count("start")).toBe(0);
    }
  });

  test("fails in the server's words, with the place of the fault", async () => {
    const { record, handle } = await connected({
      script: () => ({ end: "FAILED", error: 'Encountered "x" at line 1, column 3.' }),
    });
    const call = record.console!.execute(handle, { statement: "SEx", page }, callContext());
    expect(await refusalOf(call)).toEqual({
      kind: "query",
      message: 'Encountered "x" at line 1, column 3.',
      position: 3,
    });
  });

  test("a later part that is lost fails as a call does", async () => {
    const { record, handle } = await connected({
      script: () => ({ columns: NUMBERS, rows: numbers(600) }),
      interrupt: ({ operation }, nth) => (operation === "results" && nth > 1 ? refusedWith(404, "gone") : undefined),
    });
    const answer = await record.console!.execute(
      handle,
      { statement: "SELECT 1", page: { unlimited: true } },
      callContext(),
    );
    expect(await refusalOf(rowsOf(answer))).toEqual({
      kind: "query",
      message: "Dremio no longer holds this job. It keeps results for one day.",
    });
  });

  test("a cancel stops the job", async () => {
    const { record, handle, server } = await connected({ script: () => ({ ms: 60_000 }) });
    const run = refusalOf(record.console!.execute(handle, { statement: "SELECT 1", page, runId: "r" }, callContext()));
    // oxlint-disable-next-line no-await-in-loop -- until the job was asked after.
    while (server.count("job") === 0) await Bun.sleep(5);
    expect(await record.console!.cancel!(handle, { runId: "r" }, callContext())).toEqual({ cancelled: true });
    expect(await run).toEqual({ kind: "cancelled", message: "Dremio stopped the statement." });
    expect(server.states()).toEqual(["CANCELED"]);
  });
});

test("a folder no address can hold stands in the tree beside the others", async () => {
  const long = "\u65e5".repeat(890);
  const more = [
    ["Business", long],
    ["Business", "a"],
    ["Business", "a", "b"],
  ].map((path) => ({
    path,
    type: "CONTAINER",
    containerType: "FOLDER",
  }));
  const { record, handle } = await connected({ catalog: [...CATALOG, ...more] });
  const { containers } = (await record.objects!.tree!(
    handle,
    { action: "containers", parent: ["Business"] },
    callContext(),
  )) as { containers: readonly { name: string }[] };
  expect(containers.map(({ name }) => name)).toEqual(["(not in a folder)", "a", "a.b", `"${long}"`].sort());
});

test("a folder Dremio cannot read is asked for again only where it was away", async () => {
  const more = ["away", "broken"].map((name) => ({
    path: ["Business", name],
    type: "CONTAINER",
    containerType: "FOLDER",
  }));
  const asked: string[] = [];
  const { record, handle } = await connected({
    catalog: [...CATALOG, ...more, { path: ["Business", "away", "b"], type: "CONTAINER", containerType: "FOLDER" }],
    interrupt: ({ operation, url }) => {
      if (operation !== "entry") return undefined;
      const name = url.replace(/\?.*/, "").split("/").at(-1) as string;
      asked.push(name);
      if (name === "broken") return refusedWith(500, "IOException: cannot be read");
      return name === "away" && asked.filter((each) => each === name).length === 1 ? refusedWith(503, "") : undefined;
    },
  });
  const { containers } = (await record.objects!.tree!(
    handle,
    { action: "containers", parent: ["Business"] },
    callContext(),
  )) as { containers: readonly { name: string }[] };
  expect(containers.map(({ name }) => name)).toEqual(["(not in a folder)", "away", "away.b", "broken"]);
  expect(asked.filter((name) => name === "away")).toHaveLength(2);
  expect(asked.filter((name) => name === "broken")).toHaveLength(1);
});

test("the tree, the sources, health, the panel and the check run no statement", async () => {
  const { record, handle, server } = await connected();
  const tree = (request: TreeRequest) => record.objects!.tree!(handle, request, callContext());
  const folder = ["lake", '"sales"."eu.north"'];
  expect(await tree({ action: "containers" })).toEqual({
    containers: [
      { path: ["Business"], name: "Business", level: 0 },
      { path: ["lake"], name: "lake", level: 0 },
    ],
  });
  expect(await tree({ action: "containers", parent: ["lake"] })).toMatchObject({
    containers: [{ name: "sales" }, { path: folder, name: 'sales."eu.north"' }],
  });
  expect(await tree({ action: "count", container: ["Business"] })).toMatchObject({ counts: { view: { count: 1 } } });
  expect(await tree({ action: "list", container: folder, kind: "table" })).toEqual({
    objects: [{ path: [...folder, "orders"], name: "orders", kind: "table" }],
  });
  const columns = [{ name: "id", type: "BIGINT", nullable: true, isPrimary: false }];
  expect(await tree({ action: "describe", path: [...folder, "orders"], kind: "table" })).toMatchObject({
    detail: { columns },
  });
  expect(await tree({ action: "describeMany", container: folder, kind: "table" })).toMatchObject({
    details: [{ columns }],
  });
  const source = await record.objects!.source!(handle, { path: ["Business", "v"], kind: "view" }, callContext());
  expect(source.parts[0]).toMatchObject({ text: "SELECT 1", language: "sql" });
  expect((await record.health(handle, callContext())).description).toStartWith("Dremio 26.0.5");
  expect(await record.monitoring!.panel!(handle, { panel: "overview" }, callContext())).toMatchObject({
    overview: { metrics: [{ value: 1 }, { value: 1 }] },
  });
  expect(server.count("start")).toBe(0);
});

test("a close stops what is out, ends the login and closes every socket", async () => {
  const server = await fakeDremio({ script: () => ({ ms: 60_000 }) });
  cleanups.push(() => server.close());
  const record = served(server.port);
  const { handle } = await record.open(openContext());
  const run = refusalOf(record.console!.execute(handle, { statement: "SELECT 1", page }, callContext()));
  // oxlint-disable-next-line no-await-in-loop -- until the job was asked after.
  while (server.count("job") === 0) await Bun.sleep(5);
  await record.close(handle, callContext());
  expect((await run).kind).toBe("cancelled");
  expect(server.states()).toEqual(["CANCELED"]);
  expect(server.asked().at(-1)).toBe("logout");
  expect(server.logins.size).toBe(0);
  await Bun.sleep(50);
  expect(server.sockets.open).toBe(0);
  expect(JSON.stringify(server.requests.filter(({ operation }) => operation !== "login"))).not.toContain(PASSWORD);
});
