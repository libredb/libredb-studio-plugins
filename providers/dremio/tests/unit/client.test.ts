/** What goes out and what does not: each operation's request, the login it carries, and what is sent again. */
import { afterEach, describe, expect, test } from "bun:test";
import { type Client, createClient, type DremioRequest, type RequestBounds } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import type { DremioError } from "../../src/errors";
import { type OperationName, OPERATIONS, pathOf } from "../../src/operations";
import { PASSWORD, PASSWORD_FIELDS, TOKEN, TOKEN_FIELDS, USER } from "../helpers/credentials";
import { type Times, TIMES } from "../../src/wait";
import { passThroughEgress } from "../helpers/egress";
import { type DremioOptions, type FakeDremio, fakeDremio, type Interruption, refusal } from "../helpers/fake-dremio";
import { refusal as failure } from "../helpers/statements";

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- the client before its server, which its logout goes to.
  for (const each of open.splice(0)) await each.close();
});

interface Connected {
  readonly server: FakeDremio;
  readonly client: Client;
  send(request: DremioRequest, bounds?: Partial<RequestBounds>): ReturnType<Client["send"]>;
}

async function connected(
  options: DremioOptions = {},
  fields: Readonly<Record<string, string>> = TOKEN_FIELDS,
  times: Partial<Times> = {},
): Promise<Connected> {
  const server = await fakeDremio(options);
  const read = readConnectionOptions({ connection: { ...fields, port: server.port } });
  const client = createClient({ options: read, egress: passThroughEgress(), times: { ...TIMES, ...times } });
  open.push(client, server);
  return {
    server,
    client,
    send: (request, bounds) =>
      client.send(request, { signal: new AbortController().signal, deadline: Date.now() + 20_000, ...bounds }),
  };
}

const ID = "14cc0000-0000-0000-0000-000000000001";
const START: DremioRequest = { operation: "start", body: { sql: "SELECT 1" } };
const TOP: DremioRequest = { operation: "top" };
const answering =
  (operation: string, what: Interruption, times = Number.POSITIVE_INFINITY) =>
  (request: { readonly operation: string }, nth: number): Interruption =>
    request.operation === operation && nth <= times ? what : undefined;

describe("a request", () => {
  test.each([
    ["start", [], "POST /api/v3/sql"],
    ["job", [ID], `GET /api/v3/job/${ID}`],
    ["results", [ID], `GET /api/v3/job/${ID}/results`],
    ["cancel", [ID], `POST /api/v3/job/${ID}/cancel`],
    ["top", [], "GET /api/v3/catalog"],
    ["entry", ["lake", "a.b", "c/d %2F;?#"], "GET /api/v3/catalog/by-path/lake/a.b/c%2Fd%20%252F%3B%3F%23"],
    ["info", [], "GET /api/v3/info"],
  ] as const)("of %s is what the API documents", async (operation, parts, line) => {
    const { server, send } = await connected({ interrupt: () => ({ body: {} }) });
    await send({ operation, parts, query: { a: "b c" } });
    const [request] = server.requests;
    expect(`${request?.method} ${request?.url}`).toBe(`${line}?a=b+c`);
    expect(request?.headers).toMatchObject({
      host: `127.0.0.1:${server.port}`,
      authorization: `Bearer ${TOKEN}`,
      accept: "application/json",
      "user-agent": "LibreDB-Studio",
    });
  });

  test("beside those there is the login and its end, and no other", () => {
    expect(Object.keys(OPERATIONS)).toHaveLength(9);
  });

  test("the place of a job takes the form of an id and nothing else", () => {
    for (const parts of [[], [""], ["a", "b"], [".."], ["a/b"], ["a?b"], ["x".repeat(65)]]) {
      expect(() => pathOf("job", parts)).toThrow("The path of job takes the id of a job");
    }
    expect(() => pathOf("top", ["a"])).toThrow("nothing else");
  });

  test("a name an address does not keep is not sent", async () => {
    const { server, send } = await connected();
    const long = (length: number) => ["x".repeat(length - "/api/v3/catalog/by-path/".length)];
    for (const parts of [[], ["lake", ".."], ["."], ["a", ""], ["a\u0000"], ["a\nb"], ["\ud800"], long(8_001)]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const { kind, message } = await failure(send({ operation: "entry", parts }));
      expect(kind).toBe("refused-before-send");
      expect(message).toEndWith("Use it in the editor. Nothing was sent.");
    }
    expect(server.sockets.dialled).toBe(0);
    expect(pathOf("entry", long(8_000))).toHaveLength(8_000);
  });
});

test("an address that is too long with its query says so", async () => {
  const { send } = await connected();
  const query = { pageToken: "a".repeat(200) };
  expect(await failure(send({ operation: "entry", parts: ["x".repeat(7_970)], query }))).toMatchObject({
    kind: "query",
    message:
      "The address of this object, with the token sent beside it, is longer than Dremio takes, so it is not opened here. Use it in the editor.",
  });
});

describe("the login", () => {
  test("is one request for all who wait, and holds the password alone", async () => {
    const { server, send } = await connected({ latencyMs: 10 }, PASSWORD_FIELDS);
    await Promise.all(Array.from({ length: 10 }, () => send(TOP)));
    expect(server.count("login")).toBe(1);
    const [login, ...others] = server.requests;
    expect(login?.body).toBe(JSON.stringify({ userName: USER, password: PASSWORD }));
    expect(login?.headers).not.toHaveProperty("authorization");
    for (const { url, body, headers } of others) {
      expect(JSON.stringify([url, body, headers])).not.toContain(PASSWORD);
      expect(headers.authorization).toBe("Bearer login-1-of-this-test");
    }
  });

  test("that is refused says so, and is asked for again by the next request", async () => {
    const { server, send } = await connected({}, { ...PASSWORD_FIELDS, password: "another" });
    for (const nth of [1, 2]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, as the second signs in anew.
      expect(await failure(send(TOP))).toMatchObject({
        kind: "authentication",
        message: "Dremio refused the user or the password. A user of a single sign-on needs an access token.",
      });
      expect(server.asked()).toEqual(Array(nth).fill("login"));
    }
  });

  test.each([{ body: {} }, { body: { token: "a b" } }, { body: { token: 1 } }, { body: "<html>" }, { body: "[]" }])(
    "that is answered with no token is no Dremio: %#",
    async (answer) => {
      const { send } = await connected({ interrupt: answering("login", answer) }, PASSWORD_FIELDS);
      const { kind, message, facts } = await failure(send(START));
      expect([kind, message]).toEqual([
        "connection",
        "The server at this address did not answer as Dremio does. Check Host and Port.",
      ]);
      // The start did not go out, so nothing can have come of it.
      expect(facts.unsettled).toBeUndefined();
    },
  );

  test("that is over is made again once, for a start too", async () => {
    const { server, send } = await connected({}, PASSWORD_FIELDS);
    await send(TOP);
    server.logins.clear();
    await send(START);
    expect(server.asked()).toEqual(["login", "top", "start", "login", "start"]);
    expect(server.jobs.size).toBe(1);

    const always = await connected({ interrupt: answering("start", { status: 401, body: "" }) }, PASSWORD_FIELDS);
    expect(await failure(always.send(START))).toMatchObject({
      kind: "authentication",
      message: "Dremio refused the login of this connection. Connect again.",
    });
    expect(always.server.asked()).toEqual(["login", "start", "login", "start"]);
  });

  test("is made once where several requests find it over", async () => {
    const { server, send } = await connected({ latencyMs: 5 }, PASSWORD_FIELDS);
    await send(TOP);
    server.logins.clear();
    await Promise.all([send(TOP), send(TOP), send(START)]);
    expect(server.count("login")).toBe(2);
  });

  test("goes on for the others where one of them stops waiting", async () => {
    const gate = Promise.withResolvers<undefined>();
    const { server, send } = await connected(
      { interrupt: ({ operation }) => (operation === "login" ? gate.promise : undefined) },
      PASSWORD_FIELDS,
    );
    const stop = new AbortController();
    const stopped = failure(send(TOP, { signal: stop.signal }));
    const other = send(TOP);
    stop.abort();
    expect((await stopped).kind).toBe("cancelled");
    expect((await failure(send(TOP, { deadline: Date.now() + 40 }))).message).toBe(
      "Dremio did not answer the sign-in within 1 second.",
    );
    gate.resolve(undefined);
    await other;
    expect(server.asked()).toEqual(["login", "top"]);
  });

  test("ends with the client, in the form that ends it, and a typed token is left alone", async () => {
    const { server, client, send } = await connected({}, PASSWORD_FIELDS);
    await send(TOP);
    expect(server.logins.size).toBe(1);
    await client.close();
    await client.close();
    expect(server.logins.size).toBe(0);
    expect(server.count("logout")).toBe(1);
    expect(server.requests.at(-1)?.headers.authorization).toBe("_dremiologin-1-of-this-test");
    expect((await failure(send(TOP))).message).toBe("The connection was closed before the request was sent.");

    const typed = await connected();
    await typed.send(TOP);
    await typed.client.close();
    expect(typed.server.asked()).toEqual(["top"]);
  });

  test("that cannot be ended holds a close for a bounded time", async () => {
    const silent = { interrupt: answering("logout", "silent-after") };
    const { server, client, send } = await connected(silent, PASSWORD_FIELDS, { logoutMs: 100 });
    await send(TOP);
    await client.close();
    expect(server.count("logout")).toBe(1);
  });

  test("adds its token to what a server's text is searched for", async () => {
    const { client, send } = await connected(
      { interrupt: answering("top", refusal(400, "no login-1-of-this-test here")) },
      PASSWORD_FIELDS,
    );
    const { message } = await failure(send(TOP));
    expect(message).toBe("(the server's text was withheld because it contained the configured credential)");
    expect(client.secretForms()).toContain("login-1-of-this-test");
  });

  test("keeps looking for the token of a login that is over", async () => {
    const { server, send } = await connected(
      { interrupt: answering("info", refusal(400, "no login-1-of-this-test here")) },
      PASSWORD_FIELDS,
    );
    await send(TOP);
    server.logins.clear();
    await send(TOP);
    expect(server.count("login")).toBe(2);
    expect((await failure(send({ operation: "info" }))).message).toStartWith("(the server's text was withheld");
  });
});

describe("what is sent again", () => {
  const retried = async (operation: OperationName, answer: Interruption, times: number) => {
    const interrupt = answering(operation, answer, times);
    const { server, send } = await connected({ interrupt }, TOKEN_FIELDS, { repeatPausesMs: [1, 1, 1] });
    const parts = operation === "job" || operation === "cancel" ? [ID] : [];
    const body = operation === "start" ? { sql: "SELECT 1" } : undefined;
    const said = await failure(
      send({ operation, parts, ...(body === undefined ? {} : { body }) } as DremioRequest).then(() => {
        throw Object.assign(new Error(), { answered: true });
      }),
    ).catch((error: { answered?: boolean }) => {
      if (error.answered !== true) throw error;
      return undefined;
    });
    return { count: server.count(operation), said };
  };

  test.each([
    [{ status: 429, body: "" }],
    [{ status: 502, body: "" }],
    [{ status: 503, body: "" }],
    ["lost"],
    ["lost-after"],
  ] as const)("a read behind %j, three times at most", async (answer) => {
    expect(await retried("top", answer, 3)).toEqual({ count: 4, said: undefined });
    const { count, said } = await retried("top", answer, 9);
    expect([count, said?.facts.passing]).toEqual([4, true]);
  });

  test("a read behind a fault of the server is not, nor is one that was refused", async () => {
    for (const status of [400, 403, 404, 500]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      expect((await retried("top", { status, body: "" }, 1)).count).toBe(1);
    }
  });

  test("a start and a stop are not", async () => {
    for (const answer of [{ status: 429, body: "" }, { status: 503, body: "" }, "lost", "lost-after"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const [start, cancel] = await Promise.all([retried("start", answer, 1), retried("cancel", answer, 1)]);
      expect([start.count, cancel.count]).toEqual([1, 1]);
      const isUnsettled = typeof answer === "string" || answer.status === 503;
      expect(start.said?.facts.unsettled ?? false).toBe(isUnsettled);
    }
  });

  test("nothing where no time is left for it", async () => {
    const { server, send } = await connected({ interrupt: answering("top", { status: 503, body: "" }) });
    await failure(send(TOP, { deadline: Date.now() + 200 }));
    expect(server.count("top")).toBe(1);
    expect((await failure(send(TOP, { deadline: Date.now() }))).message).toBe("No time was left to send the request.");
  });
});

describe("an answer", () => {
  const said = async (answer: Interruption, request = TOP): Promise<DremioError> => {
    const { send } = await connected({ interrupt: answering(request.operation, answer) });
    return failure(send(request));
  };

  test("that is a redirect is not followed", async () => {
    const { message } = await said({ status: 302, headers: { location: "http://127.0.0.1:1/" }, body: "" });
    expect(message).toStartWith("The server answered with a redirect, which is not followed");
  });

  test("that is no object is no Dremio, and one of a result is handed on as its text", async () => {
    for (const body of ["", "[]", "1", "<html>"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      expect((await said({ body })).message).toContain("did not answer as Dremio does");
    }
    const { send } = await connected({ interrupt: answering("results", { body: "<é>" }) });
    expect(await send({ operation: "results", parts: [ID] })).toEqual({ body: {}, text: "<é>", bytes: 4 });
  });

  test("has a bound in bytes, in values and in depth", async () => {
    expect((await said({ body: `"${"x".repeat(32 * 1_048_576)}"` })).message).toContain("larger than 32 MiB");
    expect((await said({ body: `[${"1,".repeat(1_000_001)}1]` })).message).toContain("more than 1,000,000 values");
    expect((await said({ body: "[".repeat(65) })).message).toContain("deeper than 64 levels");
  }, 10_000);

  test("has a bound in time, but for a start, which has the time of its statement", async () => {
    const interrupt = async () => {
      await Bun.sleep(300);
      return undefined;
    };
    const { send } = await connected({ interrupt }, TOKEN_FIELDS, { requestMs: 100, repeatPausesMs: [] });
    expect((await failure(send({ operation: "info" }))).kind).toBe("timeout");
    expect((await send(START)).body).toEqual({ id: ID });
  });

  test("that never comes ends with its time or its signal", async () => {
    const { send } = await connected({ interrupt: answering("top", "silent-after") });
    expect(await failure(send(TOP, { deadline: Date.now() + 50 }))).toMatchObject({ kind: "timeout" });
    const stop = new AbortController();
    const stopped = failure(send(TOP, { signal: stop.signal }));
    setTimeout(() => stop.abort(), 20);
    expect(await stopped).toMatchObject({ kind: "cancelled", facts: { unsettled: true } });
  });
});

test("a signal that counts only until a request is sent does not end one that is on its way", async () => {
  const gate = Promise.withResolvers<undefined>();
  const { server, send } = await connected({
    interrupt: ({ operation }) => (operation === "start" ? gate.promise : undefined),
  });
  const stop = new AbortController();
  const started = send(START, { untilSent: stop.signal });
  // oxlint-disable-next-line no-await-in-loop -- until the start arrived.
  while (server.count("start") === 0) await Bun.sleep(2);
  stop.abort();
  gate.resolve(undefined);
  expect((await started).body).toEqual({ id: ID });
  expect((await failure(send(START, { untilSent: stop.signal }))).kind).toBe("cancelled");
  expect(server.count("start")).toBe(1);
});
