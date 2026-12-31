/** The nine requests as they leave, and what ends one or an answer of one. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { type Client, createClient, type HarperRequest, type RequestBounds } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { HarperError } from "../../src/errors";
import { readRole } from "../../src/read-only";
import { HEALTH, readText } from "../../src/texts";
import { BASIC, SIGN_IN } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import { denied, type FakeServer, fakeServer, type Handler, notPermitted } from "../helpers/fake-server";

const { statement } = readText("DELETE FROM t");
const READ: HarperRequest = { ask: "sql", statement: HEALTH, writes: false };
const WRITE: HarperRequest = { ask: "sql", statement, writes: true };
const MAY_HAVE = "Harper may have carried it out. Look before you run it again.";
const NOT_HARPER = "The answer is not one of Harper's operations API. Check Host and Port.";
const DELETED = { message: "2 of 2 records successfully deleted", deleted_hashes: [1, 2], skipped_hashes: [] };

let server: FakeServer;
let client: Client;
const clientOf = (port: number, readOnly = false) =>
  createClient(
    readConnectionOptions({ connection: { host: "127.0.0.1", port, ...SIGN_IN } }),
    passThroughEgress(),
    readOnly,
  );
beforeAll(async () => {
  server = await fakeServer({ results: { "DELETE FROM t": { body: DELETED } } });
  client = clientOf(server.port);
});
beforeEach(() => {
  server.requests.length = 0;
  server.operations.clear();
});
afterAll(async () => {
  client.close();
  await server.close();
});

const send = (request: HarperRequest, bounds: Partial<RequestBounds> = {}, by = client) =>
  by.send(request, { signal: new AbortController().signal, timeoutMs: 5_000, ...bounds });

async function failure(work: Promise<unknown>): Promise<HarperError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof HarperError)) throw new Error(`expected a failure of the package, got ${String(error)}`);
  return error;
}

describe("the requests", () => {
  test("are these, word for word", async () => {
    server.operations.set("describe_table", { body: {} });
    server.operations.set("system_information", { body: {} });
    const role = readRole([{ database: "shop", table: "dog" }]);
    const asked: readonly HarperRequest[] = [
      WRITE,
      { ask: "sqlLowered", statement: HEALTH, role },
      { ask: "describeAll" },
      { ask: "describeAllCounted" },
      { ask: "describeTable", database: 'a"b', table: "dog" },
      { ask: "user" },
      { ask: "userLowered" },
      { ask: "version" },
      { ask: "system" },
    ];
    // oxlint-disable-next-line no-await-in-loop -- one after the other, so they are recorded in this order.
    for (const request of asked) await send(request);
    const rights = '{"read":true,"insert":false,"update":false,"delete":false,"attribute_permissions":[]}';
    expect(server.requests.map(({ text }) => text)).toEqual([
      '{"operation":"sql","sql":"DELETE FROM t"}',
      `{"operation":"sql","sql":"SELECT 1","impersonate":{"role":{"permission":{"super_user":false,"operations":["sql"],"shop":{"tables":{"dog":${rights}}}}}}}`,
      '{"operation":"describe_all","skip_record_count":true}',
      '{"operation":"describe_all"}',
      '{"operation":"describe_table","database":"a\\"b","table":"dog","skip_record_count":true}',
      '{"operation":"user_info"}',
      '{"operation":"user_info","impersonate":{"role":{"permission":{"super_user":false,"operations":["user_info"]}}}}',
      '{"operation":"registration_info"}',
      '{"operation":"system_information","attributes":["time","memory","system"]}',
    ]);
    for (const { method, address, headers } of server.requests) {
      expect(`${method} ${address}`).toBe("POST /");
      expect(headers.authorization).toBe(`Basic ${BASIC}`);
      expect(headers["content-type"]).toBe("application/json");
    }
  });

  test("are none where no time is left", async () => {
    const late = await failure(send(WRITE, { timeoutMs: 0 }));
    expect(late).toMatchObject({ kind: "timeout", fate: "not-sent" });
    expect(late.message).toBe("No time was left to send the request. Nothing was run.");
    expect(server.requests).toEqual([]);
  });

  test("of a write leave no client that is read-only", async () => {
    const reader = clientOf(server.port, true);
    await expect(send(WRITE, {}, reader)).rejects.toThrow("read-only");
    expect(await send(READ, {}, reader)).toBe('[{"1":1}]');
    expect(server.sent()).toEqual(["SELECT 1"]);
    reader.close();
  });

  test("of a closed client leave nowhere", async () => {
    const closed = clientOf(server.port);
    closed.close();
    expect((await failure(send(WRITE, {}, closed))).message).toBe("The connection was closed. Nothing was run.");
    expect(server.requests).toEqual([]);
  });
});

describe("what became of a write is told by its answer", () => {
  test.each([
    [400, undefined],
    [401, undefined],
    [403, undefined],
    [404, undefined],
    [500, "unknown"],
    [503, "unknown"],
    [418, "unknown"],
  ] as const)("status %d", async (status, fate) => {
    server.operations.set("sql", { status, body: { error: "no" } });
    const refused = await failure(send(WRITE));
    expect(refused.fate).toBe(fate);
    expect(refused.message.endsWith(MAY_HAVE)).toBe(fate === "unknown");
  });

  test("a column the server does not know ends a statement before it is run", async () => {
    server.operations.set("sql", { status: 500, body: { error: "unknown column `a b`" } });
    const refused = await failure(send(WRITE));
    expect([refused.kind, refused.message, refused.fate]).toEqual(["query", "unknown column `a b`.", undefined]);
  });

  test.each([
    [200, "no JSON"],
    [200, ""],
    [200, '{"deleted_hashes":['],
    [200, `{"deleted_hashes":[],"sent":"${BASIC}"}`],
    [404, "Not found"],
    [400, "[]"],
    [500, '{"error":7}'],
  ] as const)("status %d of another form: %s", async (status, body) => {
    server.operations.set("sql", { status, body });
    const refused = await failure(send(WRITE));
    expect(refused).toMatchObject({ kind: "connection", fate: "unknown" });
    expect(refused.message).toEndWith(MAY_HAVE);
    expect(refused.message).not.toContain(BASIC);
  });

  test("or by none: a cut connection, a redirect", async () => {
    server.operations.set("sql", (_request, response) => void response.destroy());
    const cut = await failure(send(WRITE));
    expect(cut).toMatchObject({ kind: "connection", fate: "unknown" });
    expect(cut.message).toEndWith(`Check Host, Port and the network path. ${MAY_HAVE}`);
    server.operations.set("sql", { status: 307, headers: { location: "/" } });
    const redirected = await failure(send(WRITE));
    expect(redirected).toMatchObject({ kind: "connection", fate: "unknown" });
    expect(redirected.message).toContain("a redirect, which is not followed");
    expect(server.requests).toHaveLength(2);
  });

  test("and nothing ran where nobody listens", async () => {
    const nowhere = clientOf(REFUSED_LOOPBACK_PORT);
    const refused = await failure(send(WRITE, {}, nowhere));
    expect(refused).toMatchObject({ kind: "connection", fate: "not-sent" });
    expect(refused.message).toEndWith("Check Host, Port and the network path. Nothing was run.");
    nowhere.close();
  });
});

describe("a refusal of the server's", () => {
  const said = async (status: number, body: object) => {
    server.operations.set("sql", { status, body });
    const { kind, message } = await failure(send(READ));
    return [kind, message];
  };

  test.each([
    [401, "Login failed", "authentication", "The server refused the user or the password."],
    [
      ...([401, "Only super_user can use impersonation"] as const),
      ...(["authentication", "Only super_user can use impersonation."] as const),
    ],
    [400, "unknown column _", "query", "unknown column _."],
    [404, "Table 'shop.x' does not exist", "query", "Table 'shop.x' does not exist."],
    [500, "disk full", "database", "disk full."],
    [
      ...([400, "Operation 'describe_all' not found"] as const),
      ...([
        "connection",
        "This server does not know an operation this package needs. It was made for Harper 5.",
      ] as const),
    ],
    [
      ...([500, "There was a problem performing this search. Please check the logs and try again."] as const),
      "database",
      "There was a problem performing this search. Please check the logs and try again. Harper says no more than this. An attribute named like a word of SQL, or a form of SELECT its documents do not list, answers so.",
    ],
  ] as const)("%d %s", async (status, error, kind, message) => {
    expect(await said(status, { error })).toEqual([kind, message]);
  });

  const of = (answer: { readonly body?: unknown }) => said(403, answer.body as object);

  test("names the operation, the table and the attribute the role lacks", async () => {
    expect(await of(notPermitted("sql"))).toEqual([
      "permission",
      "Operation 'sql' is not permitted for this role's operations configuration.",
    ]);
    const table = { schema: "shop", table: "item", required_table_permissions: ["insert"] };
    expect(await of(denied([{ ...table, required_attribute_permissions: [] }]))).toEqual([
      "permission",
      "The role of this user lacks insert on shop.item.",
    ]);
    const attribute = { attribute_name: "price", required_permissions: ["read"] };
    expect(
      await of(denied([{ ...table, required_table_permissions: [], required_attribute_permissions: [attribute] }])),
    ).toEqual(["permission", "The role of this user lacks read for price on shop.item."]);
  });

  test("names what is not there, and says that it may only not be seen", async () => {
    expect(await of(denied([], ["Table 'shop.x' does not exist"]))).toEqual([
      "permission",
      "Table 'shop.x' does not exist. It is not there, or this user may not see it.",
    ]);
  });

  test("names five of many, and one of a form it does not know by none", async () => {
    const many = Array.from({ length: 7 }, (_, at) => `Operation 'o${at}' is not permitted`);
    const [, message] = await of(denied(many));
    expect(message).toContain("'o4' is not permitted. And 2 more.");
    expect(message).not.toContain("o5");
    for (const unknown of [[7], [{ schema: "shop" }], []]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await of(denied(unknown))).toEqual(["permission", "The role of this user does not allow this."]);
    }
    expect(await said(403, { error: "no" })).toEqual(["permission", "The role of this user does not allow this."]);
  });
});

test("a port that may speak TLS is named where a first request is cut off, and nowhere else", async () => {
  const MAY_SPEAK_TLS = "The port may speak TLS: then choose an SSL mode under SSL / TLS.";
  const firstOf = async (answer: Handler): Promise<string> => {
    server.operations.set("sql", answer);
    const fresh = clientOf(server.port);
    const { message } = await failure(send(READ, {}, fresh));
    fresh.close();
    return message;
  };
  const cut: Handler = (_request, response) => void response.destroy();
  expect(await firstOf(cut)).toEndWith(MAY_SPEAK_TLS);
  expect(await firstOf({ headers: { "content-encoding": "gzip" }, body: "x" })).not.toContain(MAY_SPEAK_TLS);
  expect(await firstOf({ headers: { "x-long": "x".repeat(40_000) }, body: [] })).not.toContain(MAY_SPEAK_TLS);
  const worked = clientOf(server.port);
  server.operations.set("sql", { status: 400, body: { error: "no" } });
  await failure(send(READ, {}, worked));
  server.operations.set("sql", cut);
  expect((await failure(send(READ, {}, worked))).message).not.toContain(MAY_SPEAK_TLS);
  worked.close();
});

describe("a read", () => {
  test("ends with its signal and with its time, and says nothing of a write", async () => {
    server.operations.set("sql", () => undefined);
    const controller = new AbortController();
    const waiting = failure(send(READ, { signal: controller.signal }));
    setTimeout(() => controller.abort(), 20);
    expect(await waiting).toMatchObject({ kind: "cancelled", message: "The request was cancelled." });
    const late = await failure(send(READ, { timeoutMs: 30 }));
    expect(late).toMatchObject({ kind: "timeout", message: "The server did not answer within 1 second." });
  });

  test("of rows is answered as its text, and of anything else of another server is told so", async () => {
    server.operations.set("sql", { status: 200, body: "<html>" });
    expect(await send(READ)).toBe("<html>");
    server.operations.set("describe_all", { status: 200, body: "<html>" });
    expect((await failure(send({ ask: "describeAll" }))).message).toBe(NOT_HARPER);
    server.operations.delete("describe_all");
  });
});

test("a write waits for no read", async () => {
  server.operations.set("sql", ({ sql }) => (sql === "SELECT 1" ? undefined : { body: DELETED }));
  const controller = new AbortController();
  const reads = Array.from({ length: 8 }, () => failure(send(READ, { signal: controller.signal })));
  expect(await send(WRITE)).toEqual(DELETED);
  controller.abort();
  expect((await Promise.all(reads)).every(({ kind }) => kind === "cancelled")).toBe(true);
});
