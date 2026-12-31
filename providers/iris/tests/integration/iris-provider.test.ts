/** The whole record as Studio's host reaches it, over the double: the open, each call, and the close. */
import { afterEach, describe, expect, test } from "bun:test";
import { BASIC, PASSWORD } from "../helpers/credentials";
import { loopbackEgress } from "../helpers/egress";
import { type FakeServer, fakeServer, page, root } from "../helpers/fake-server";
import {
  callContext,
  connected,
  openContext,
  type Opening,
  readAll,
  refusalOf,
  served,
  until,
} from "../helpers/served";

const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closing.splice(0).map((close) => close()));
});

async function connect(...args: Parameters<typeof connected>) {
  const connection = await connected(...args);
  closing.push(connection.close);
  return connection;
}

async function refusedOpen(answers: Parameters<typeof fakeServer>[0], opening: Opening = {}) {
  const server: FakeServer = await fakeServer(answers);
  closing.push(server.close);
  const refusal = await refusalOf(served().open(openContext(server.port, opening)));
  return { server, ...refusal };
}

describe("an open", () => {
  test("asks for the root once, and dials through the egress service", async () => {
    const egress = loopbackEgress();
    const { server } = await connect({}, { egress, connection: { host: "iris.example", allowInsecureAuth: true } });
    expect(server.requests.map(({ method, path }) => `${method} ${path}`)).toEqual(["GET /api/atelier/"]);
    expect(egress.resolved).toEqual(["iris.example"]);
  });

  test("is refused for a wrong password, without it in the refusal, and leaves no socket", async () => {
    const { server, kind, message } = await refusedOpen({}, { connection: { password: `${PASSWORD}x` } });
    expect(kind).toBe("authentication");
    expect(message).not.toContain(PASSWORD);
    await Bun.sleep(30);
    expect(server.sockets.open).toBe(0);
  });

  test("is refused where another server answers, for another namespace, and without the egress service", async () => {
    expect(await refusedOpen({ root: page(200, `<html>${BASIC}`) })).toMatchObject({ kind: "connection" });
    expect(await refusedOpen({ root: root({ api: 3 }) })).toMatchObject({ kind: "config" });
    expect(await refusedOpen({}, { connection: { database: "OTHER" } })).toMatchObject({
      kind: "config",
      message: "The account cannot use this namespace, or it does not exist. Check Namespace.",
    });
    const { server, kind } = await refusedOpen({}, { egress: null });
    expect(kind).toBe("config");
    expect(server.requests).toEqual([]);
  });
});

test("answers its health, tree, sources, panels and cautions", async () => {
  const quoted = 'SELECT 1 AS "a b"';
  const { record, handle } = await connect({ [quoted]: { columns: ["a b INTEGER"], rows: [["1"]] } });
  expect(await record.health(handle, callContext())).toMatchObject({ description: "InterSystems IRIS 2026.3" });
  const tree = (request: object) => record.objects?.tree?.(handle, request as never, callContext());
  expect(await tree({ action: "containers" })).toMatchObject({ containers: [{ name: "Shop" }, { name: "Tools" }] });
  expect(await tree({ action: "count", container: ["Shop"] })).toMatchObject({ counts: { table: { count: 3 } } });
  expect(await tree({ action: "describe", path: ["Shop", "Item"], kind: "table" })).toMatchObject({
    detail: { columns: [{ name: "id", isPrimary: true }, {}, {}, { defaultValue: '{"a": 1.50}' }] },
  });
  const source = await record.objects?.source?.(handle, { path: ["Shop", "Open"], kind: "view" }, callContext());
  expect(source?.parts[0]).toHaveProperty("text", expect.stringContaining('CREATE VIEW "Shop"."Open"'));
  const panel = (request: object) => record.monitoring?.panel?.(handle, request as never, callContext());
  expect(await panel({ panel: "overview" })).toMatchObject({ overview: { tableCount: 3 } });
  expect(await panel({ panel: "activeSessions", limit: 50 })).toMatchObject({ activeSessions: [{ pid: "101" }, {}] });
  const { cautions = [] } = (await record.testConnection?.check?.(handle, callContext())) ?? {};
  expect(cautions.map(({ id }) => id)).toEqual(["wide-api"]);
});

test("a panel the manifest does not offer is refused by the package too", async () => {
  const { irisProviderImpl } = await import("../../src/provider");
  const { server } = await connect();
  const impl = irisProviderImpl();
  const { handle } = await impl.open(openContext(server.port));
  await expect(
    (async () => impl.monitoring?.panel?.(handle, { panel: "storage" } as never, callContext()))(),
  ).rejects.toThrow();
  await impl.close(handle, callContext());
});

test("runs a read on a read-only connection, with a null told from a zero, and refuses a write unsent", async () => {
  const { record, handle, server } = await connect(
    { "SELECT n FROM t": { columns: ["n BIGINT"], rows: [["9007199254740993"], ["0"], [null]] } },
    { policy: { refuseWrites: true } },
  );
  const run = (statement: string) =>
    record.console.execute(handle, { statement, page: { offset: 0, limit: 50 } }, callContext());
  expect((await readAll(await run("SELECT n FROM t"))).rows).toEqual([["9007199254740993"], [0], [null]]);
  const before = server.requests.length;
  expect(await refusalOf(run("DROP TABLE t"))).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
  expect(server.requests).toHaveLength(before);
});

test("a close ends what is out and leaves no socket", async () => {
  let isOut = false;
  const { record, handle, server } = await connected({ "SELECT 1": () => void (isOut = true) });
  closing.push(server.close);
  const request = { statement: "SELECT 1", page: { offset: 0, limit: 5 } };
  const run = refusalOf(record.console.execute(handle, request, callContext()));
  await until(() => isOut);
  await record.close(handle, callContext());
  expect((await run).kind).toBe("connection");
  await Bun.sleep(30);
  expect(server.sockets.open).toBe(0);
});
