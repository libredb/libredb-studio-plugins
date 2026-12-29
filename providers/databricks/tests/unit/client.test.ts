/** What goes out and what does not: each operation's request, the token it carries, and what is sent again. */
import { afterEach, describe, expect, test } from "bun:test";
import { type Client, createClient, type DatabricksRequest, type RequestBounds } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { DatabricksError } from "../../src/errors";
import { type OperationName, OPERATIONS } from "../../src/operations";
import { CLIENT_SECRET, PRINCIPAL_FIELDS, TOKEN, TOKEN_FIELDS, WAREHOUSE_ID } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import { type DatabricksOptions, type FakeDatabricks, fakeDatabricks, refusal } from "../helpers/fake-databricks";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
  for (const each of open.splice(0)) await each.close();
});

interface Connected {
  readonly server: FakeDatabricks;
  readonly client: Client;
  send(request: DatabricksRequest, bounds?: Partial<RequestBounds>): ReturnType<Client["send"]>;
}

async function connected(
  options: DatabricksOptions = {},
  fields: Readonly<Record<string, string>> = TOKEN_FIELDS,
  readOnly = false,
): Promise<Connected> {
  const server = await fakeDatabricks(options);
  const read = readConnectionOptions({ connection: fields });
  const origin = { scheme: "http", host: "127.0.0.1", port: server.port } as const;
  const client = createClient({ options: { ...read, origin, tls: null }, readOnly, egress: passThroughEgress() });
  open.push(client, server);
  return {
    server,
    client,
    send: (request, bounds) =>
      client.send(request, { signal: new AbortController().signal, deadline: Date.now() + 20_000, ...bounds }),
  };
}

async function failure(work: Promise<unknown>): Promise<DatabricksError> {
  const error = await work.then(
    (answer) => new Error(`answered ${JSON.stringify(answer)}`),
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof DatabricksError)) throw error;
  return error;
}

const START: DatabricksRequest = { operation: "start", body: { statement: "select 1", warehouse_id: WAREHOUSE_ID } };
const WAREHOUSE: DatabricksRequest = { operation: "warehouse", parts: [WAREHOUSE_ID] };

describe("a request", () => {
  test.each([
    ["start", [], "POST /api/2.0/sql/statements/"],
    ["status", ["id-1"], "GET /api/2.0/sql/statements/id-1"],
    ["chunk", ["id-1", "3"], "GET /api/2.0/sql/statements/id-1/result/chunks/3"],
    ["cancel", ["id-1"], "POST /api/2.0/sql/statements/id-1/cancel"],
    ["warehouse", ["abc"], "GET /api/2.0/sql/warehouses/abc"],
    ["history", [], "GET /api/2.0/sql/history/queries"],
    ["catalogs", [], "GET /api/2.1/unity-catalog/catalogs"],
    ["schemas", [], "GET /api/2.1/unity-catalog/schemas"],
    ["tables", [], "GET /api/2.1/unity-catalog/tables"],
    ["volumes", [], "GET /api/2.1/unity-catalog/volumes"],
    ["functions", [], "GET /api/2.1/unity-catalog/functions"],
    ["table", ["a.b.c d"], "GET /api/2.1/unity-catalog/tables/a.b.c%20d"],
    ["volume", ["a.b.c"], "GET /api/2.1/unity-catalog/volumes/a.b.c"],
    ["function", ["a.b.c"], "GET /api/2.1/unity-catalog/functions/a.b.c"],
  ] as const)("of %s is what the API documents", async (operation, parts, line) => {
    const { server, send } = await connected({ interrupt: () => ({ body: {} }) });
    await send({ operation, parts, query: { a: "b c" } });
    const [request] = server.requests;
    expect(`${request?.method} ${request?.path}`).toBe(line);
    expect(request?.query.get("a")).toBe("b c");
    expect(request?.headers).toMatchObject({
      authorization: `Bearer ${TOKEN}`,
      accept: "application/json",
      "user-agent": "LibreDB-Studio",
    });
    expect(request?.headers).not.toHaveProperty("x-databricks-org-id");
  });

  test("every operation of the table is one of those", () => {
    expect(Object.keys(OPERATIONS)).toHaveLength(14);
  });

  test("names the workspace where one is set", async () => {
    const { server, send } = await connected({}, { ...TOKEN_FIELDS, workspaceId: "42" });
    await send(WAREHOUSE);
    expect(server.requests[0]?.headers["x-databricks-org-id"]).toBe("42");
  });

  test("a part of a path stays one part", async () => {
    const { server, send } = await connected();
    await failure(send({ operation: "status", parts: ["a/../../b?c#d"] }));
    expect(server.requests[0]?.path).toBe("/api/2.0/sql/statements/a%2F..%2F..%2Fb%3Fc%23d");
    for (const parts of [[".."], ["."]]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      expect((await failure(send({ operation: "status", parts }))).kind).toBe("config");
    }
    expect(server.requests).toHaveLength(1);
  });

  test("a path that is not filled is a defect", async () => {
    const { send } = await connected();
    for (const parts of [[], [""], ["a", "b"]]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      await expect(send({ operation: "status", parts })).rejects.toThrow("The path of status takes");
    }
  });
});

describe("what is sent again", () => {
  const retried = async (operation: OperationName, answer: ReturnType<typeof refusal>, times: number) => {
    const { server, send } = await connected({
      interrupt: (_, nth) => (nth <= times ? { ...answer, headers: { "retry-after": "0" } } : { body: { ok: true } }),
    });
    const parts = ["start", "catalogs"].includes(operation) ? [] : ["id-1"];
    const said = await send({ operation, parts }).then(
      ({ body }) => body,
      (error: unknown) => error,
    );
    return { sent: server.requests.length, said };
  };

  test.each(["start", "cancel", "status", "catalogs"] as const)("%s after a 429, three times", async (operation) => {
    const busy = refusal(429, "REQUEST_LIMIT_EXCEEDED", "x");
    expect(await retried(operation, busy, 3)).toEqual({ sent: 4, said: { ok: true } });
    const { sent, said } = await retried(operation, busy, 9);
    expect(sent).toBe(4);
    expect(said).toBeInstanceOf(DatabricksError);
  });

  test.each(["cancel", "status", "catalogs"] as const)("%s after a 503", async (operation) => {
    expect(await retried(operation, refusal(503, "TEMPORARILY_UNAVAILABLE", "x"), 1)).toEqual({
      sent: 2,
      said: { ok: true },
    });
  });

  test.each([500, 502, 503, 504])("a start after a %d is not", async (status) => {
    const { sent, said } = await retried("start", refusal(status, "TEMPORARILY_UNAVAILABLE", "x"), 1);
    expect(sent).toBe(1);
    expect((said as DatabricksError).facts.unsettled).toBe(true);
  });

  test.each(["lost", "lost-after", "silent-after"] as const)("a start whose answer is %s is not", async (how) => {
    const { server, send } = await connected({ interrupt: () => how });
    const error = await failure(send(START, { deadline: Date.now() + 400 }));
    expect(error.facts.unsettled).toBe(true);
    expect(server.requests).toHaveLength(1);
  });

  test("the pause the server names is kept, and nothing is sent again where it is longer than is waited for", async () => {
    const { server, send } = await connected({
      interrupt: (_, nth) => (nth === 1 ? { ...refusal(429, "x", "x"), headers: { "retry-after": "1" } } : undefined),
    });
    const started = performance.now();
    await send(WAREHOUSE);
    expect(performance.now() - started).toBeGreaterThan(950);
    expect(server.requests).toHaveLength(2);
    for (const request of [WAREHOUSE, START]) {
      const long = await connected({
        interrupt: () => ({ ...refusal(429, "x", "x"), headers: { "retry-after": "30" } }),
      });
      const again = performance.now();
      expect((await failure(long.send(request))).facts.status).toBe(429);
      expect(performance.now() - again).toBeLessThan(240);
      expect(long.server.requests).toHaveLength(1);
    }
  });

  test("nothing is sent behind the deadline or a cancel", async () => {
    const busy = { interrupt: () => refusal(429, "x", "x") };
    const { server, send } = await connected(busy);
    await failure(send(WAREHOUSE, { deadline: Date.now() + 100 }));
    expect(server.requests).toHaveLength(1);
    const stop = new AbortController();
    const other = await connected(busy);
    const waiting = failure(other.send(START, { untilSent: stop.signal }));
    await Bun.sleep(100);
    stop.abort();
    const error = await waiting;
    expect(error.kind).toBe("cancelled");
    expect(error.facts.unsettled).toBeUndefined();
    expect(other.server.requests).toHaveLength(1);
  });
});

describe("where a token goes", () => {
  test("a redirect is not followed, to the same host either", async () => {
    const elsewhere = await fakeDatabricks();
    open.push(elsewhere);
    for (const location of [`http://127.0.0.1:${elsewhere.port}/api`, "/api/2.0/sql/warehouses/x"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const { server, send } = await connected({ interrupt: () => ({ status: 302, headers: { location } }) });
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const error = await failure(send(WAREHOUSE));
      expect(error.message).toBe(
        "The address answered with a redirect, which is not followed, so the token goes nowhere else.",
      );
      expect(server.requests).toHaveLength(1);
    }
    expect(elsewhere.sockets.dialled).toBe(0);
  });

  test("a closed client sends nothing", async () => {
    const { server, client, send } = await connected();
    client.close();
    expect((await failure(send(WAREHOUSE))).message).toContain("closed");
    expect(server.requests).toHaveLength(0);
  });
});

describe("a service principal", () => {
  test("asks for one token for all who wait, and sends its secret there alone", async () => {
    const { server, send } = await connected({ latencyMs: 20 }, { ...PRINCIPAL_FIELDS, workspaceId: "42" });
    await Promise.all(Array.from({ length: 10 }, () => send(WAREHOUSE)));
    expect(server.count("token")).toBe(1);
    const [first, ...rest] = server.requests;
    expect(first?.body).toBe("grant_type=client_credentials&scope=sql+unity-catalog%3Aread");
    expect(first?.query.get("o")).toBe("42");
    for (const { headers, body, operation } of rest) {
      expect(operation).toBe("warehouse");
      expect(JSON.stringify(headers) + body).not.toContain(CLIENT_SECRET);
      expect(headers.authorization).toStartWith("Bearer minted-");
    }
  });

  test("starts a statement of a read-only connection with a token for reads alone, and asks with the other", async () => {
    const { server, send } = await connected({}, PRINCIPAL_FIELDS, true);
    const { body } = await send(START);
    await send({ operation: "status", parts: [String(body.statement_id)] });
    const scopes = server.requests
      .filter(({ operation }) => operation === "token")
      .map((each) => new URLSearchParams(each.body).get("scope"));
    expect(scopes).toEqual(["sql:restricted-query", "sql unity-catalog:read"]);
    const [started, asked] = server.requests.filter(({ operation }) => operation !== "token");
    expect(started?.token).not.toBe(asked?.token as string);
  });

  test("a stop can carry the token the statement was started with", async () => {
    const { server, send } = await connected({ restrictedAsks: true }, PRINCIPAL_FIELDS, true);
    const { body } = await send(START);
    await send({ operation: "cancel", parts: [String(body.statement_id)], asStarter: true });
    const [started, stopped] = server.requests.filter(({ operation }) => operation !== "token");
    expect(stopped?.token).toBe(started?.token as string);
  });

  test("on another connection one token does both", async () => {
    const { server, send } = await connected({}, PRINCIPAL_FIELDS);
    const { body } = await send(START);
    await send({ operation: "status", parts: [String(body.statement_id)] });
    expect(server.count("token")).toBe(1);
  });

  test("no token for reads alone: nothing starts, and the other is not taken in its place", async () => {
    const { server, send } = await connected(
      { principalScopes: ["sql", "unity-catalog:read"] },
      PRINCIPAL_FIELDS,
      true,
    );
    await send(WAREHOUSE);
    const error = await failure(send(START));
    expect(error.message).toContain("Nothing was started.");
    expect(error.facts.unsettled).toBeUndefined();
    expect(server.count("start")).toBe(0);
  });

  test("a token is asked for again a minute before its end", async () => {
    for (const [tokenLives, tokens] of [
      [59, 2],
      [70, 1],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const { server, send } = await connected({ tokenLives }, PRINCIPAL_FIELDS);
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      await send(WAREHOUSE);
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      await send(WAREHOUSE);
      expect(server.count("token")).toBe(tokens);
    }
  });

  test("a token that was revoked is replaced once, for a read alone", async () => {
    const { server, send } = await connected({}, PRINCIPAL_FIELDS);
    await send(WAREHOUSE);
    server.revoke(server.requests.at(-1)?.token as string);
    await send(WAREHOUSE);
    expect(server.asked()).toEqual(["token", "warehouse", "warehouse", "token", "warehouse"]);
    server.revoke(server.requests.at(-1)?.token as string);
    expect((await failure(send(START))).kind).toBe("authentication");
    expect(server.count("start")).toBe(1);
    await send(START);
    expect(server.count("start")).toBe(2);

    const always = await connected(
      { interrupt: ({ operation }) => (operation === "token" ? undefined : refusal(401, "x", "x")) },
      PRINCIPAL_FIELDS,
    );
    await failure(always.send(WAREHOUSE));
    expect(always.server.asked()).toEqual(["token", "warehouse", "token", "warehouse"]);
  });

  test("a wrong secret, an answer that is lost and one of another form", async () => {
    const wrong = await connected({}, { ...PRINCIPAL_FIELDS, password: "another" });
    expect((await failure(wrong.send(START))).message).toBe(
      "Databricks refused the client ID or the secret of the service principal.",
    );
    for (const answer of [
      "lost",
      { body: "<html>" },
      { body: {} },
      { body: { access_token: "a b", token_type: "Bearer", expires_in: 1 } },
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const { server, send } = await connected(
        { interrupt: ({ operation }) => (operation === "token" ? answer : undefined) },
        PRINCIPAL_FIELDS,
      );
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const error = await failure(send(START));
      expect(error.kind).toBe("connection");
      expect(error.facts.unsettled).toBeUndefined();
      expect(server.asked()).toEqual(["token"]);
    }
  });

  test("the token endpoint is asked again after a 429, and the request it was for is not repeated for that", async () => {
    const { server, send } = await connected(
      {
        interrupt: ({ operation }) =>
          operation === "token" ? { ...refusal(429, "x", "x"), headers: { "retry-after": "0" } } : undefined,
      },
      PRINCIPAL_FIELDS,
    );
    await failure(send(WAREHOUSE));
    expect(server.asked()).toEqual(["token", "token", "token", "token"]);
  });

  test("a token it was given is searched for in a server's text as the secret is", async () => {
    const { client, server, send } = await connected(
      {
        interrupt: ({ operation, token }) =>
          operation === "warehouse" ? refusal(400, "X", `you sent ${token}`) : undefined,
      },
      PRINCIPAL_FIELDS,
    );
    expect((await failure(send(WAREHOUSE))).message).toContain("withheld");
    expect(client.secretForms()).toContain(server.requests.at(-1)?.token as string);
  });

  test("one who stops waiting does not end the request of the others", async () => {
    const { server, send } = await connected({ latencyMs: 50 }, PRINCIPAL_FIELDS);
    const stop = new AbortController();
    const [gone, stays] = [failure(send(WAREHOUSE, { signal: stop.signal })), send(WAREHOUSE)];
    await Bun.sleep(20);
    stop.abort();
    expect((await gone).kind).toBe("cancelled");
    await stays;
    expect(server.asked()).toEqual(["token", "warehouse"]);
  });
});

describe("an answer", () => {
  test("that is no object is not Databricks'", async () => {
    for (const body of ["", "[]", "null", "1", "<html>"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const { send } = await connected({ interrupt: () => ({ body }) });
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      expect((await failure(send(WAREHOUSE))).message).toContain("not Databricks' own");
    }
  });

  test("to a stop may be empty", async () => {
    const { send } = await connected({ interrupt: () => ({ body: "" }) });
    expect((await send({ operation: "cancel", parts: ["x"] })).body).toEqual({});
  });

  test("that nests too deep or holds too much is not parsed", async () => {
    const deep = await connected({ interrupt: () => ({ body: `${"[".repeat(201)}` }) });
    expect((await failure(deep.send(WAREHOUSE))).message).toContain("nests deeper");
    const wide = await connected({ interrupt: () => ({ body: `[${"0,".repeat(3_000_001)}0]` }) });
    expect((await failure(wide.send(WAREHOUSE))).message).toContain("more than 3,000,000 values");
    const large = await connected({ interrupt: () => ({ body: `"${"x".repeat(33 * 1_048_576)}"` }) });
    expect((await failure(large.send(WAREHOUSE))).message).toContain("larger than 32 MiB");
  });

  test("an address nobody answers at", async () => {
    const { server, send } = await connected();
    await server.close();
    const error = await failure(send(START));
    expect(error.kind).toBe("connection");
    expect(error.message).toContain("Check Server hostname");
    expect(error.facts.unsettled).toBe(false);
  });
});
