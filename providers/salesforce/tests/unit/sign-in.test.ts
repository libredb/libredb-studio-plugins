/**
 * The token, from the page on the client credentials flow: how it is asked for, that callers share one, and what
 * happens when Salesforce ends its session.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { bounds, clientAt, failureOf } from "../helpers/client";
import { CONSUMER_KEY, CONSUMER_SECRET } from "../helpers/credentials";
import { type FakeSalesforce, fakeSalesforce, problem, type SalesforceOptions } from "../helpers/fake-salesforce";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((each) => each.close()));
});

async function connected(options: SalesforceOptions = {}) {
  const server = await fakeSalesforce(options);
  const client = clientAt(server.port);
  open.push(client, server);
  return { server, client };
}

const tokenOf = (server: FakeSalesforce, at: number) => server.requests.at(at)?.headers.authorization;

test("the request for a token is the one of the page, and the secret goes nowhere else", async () => {
  const { server, client } = await connected();
  await client.send({ operation: "root" }, bounds());
  const [token, root] = server.requests;
  const basic = Buffer.from(`${CONSUMER_KEY}:${CONSUMER_SECRET}`).toString("base64");
  expect(token).toMatchObject({
    method: "POST",
    url: "/services/oauth2/token",
    body: "grant_type=client_credentials",
    headers: {
      authorization: `Basic ${basic}`,
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": "LibreDB-Studio",
    },
  });
  expect(root?.headers.authorization).toBe("Bearer 00Dexample!a-token-of-this-test-1");
  const others = JSON.stringify(server.requests.slice(1));
  expect(others).not.toContain(CONSUMER_SECRET);
  expect(others).not.toContain(basic);
});

test("ten callers at once share one token, and one who gives up fails alone", async () => {
  const { server, client } = await connected({ latencyMs: 20 });
  const leaving = new AbortController();
  const left = failureOf(client.send({ operation: "root" }, bounds({ signal: leaving.signal })));
  const stayed = Array.from({ length: 9 }, () => client.send({ operation: "root" }, bounds()));
  setTimeout(() => leaving.abort(), 5);
  expect((await left).kind).toBe("cancelled");
  await Promise.all(stayed);
  expect({ tokens: server.count("token"), roots: server.count("root") }).toEqual({ tokens: 1, roots: 9 });
});

describe("an answer that is no token", () => {
  test.each([
    ["another type", { access_token: "t", token_type: "MAC" }],
    ["no type", { access_token: "t" }],
    ["no token", { token_type: "Bearer" }],
    ["a token with a line break", { access_token: "a\nb: c", token_type: "Bearer" }],
    ["a token too long for a header", { access_token: "t".repeat(8_001), token_type: "Bearer" }],
    ["a list", []],
    ["a page", "<html>Sign in</html>"],
  ])("%s", async (_what, body) => {
    const { client, server } = await connected({
      interrupt: ({ operation }) => (operation === "token" ? { body } : undefined),
    });
    const { kind, message } = await failureOf(client.send({ operation: "root" }, bounds()));
    expect({ kind, message }).toEqual({
      kind: "connection",
      message: "The address did not answer as the Salesforce API does.",
    });
    expect(server.asked()).toEqual(["token"]);
  });

  test("the type is read whatever its case, and a failed request for one keeps nothing", async () => {
    const { client, server } = await connected({
      interrupt: ({ operation }, nth) =>
        operation === "token" && nth === 1 ? { status: 503, body: "<html>maintenance</html>" } : undefined,
    });
    expect((await failureOf(client.send({ operation: "root" }, bounds()))).message).toContain("not available");
    await client.send({ operation: "root" }, bounds());
    expect(server.asked()).toEqual(["token", "token", "root"]);
  });
});

describe("a session that ended", () => {
  test("gets one new token, and the request goes out once more", async () => {
    const { client, server } = await connected();
    await client.send({ operation: "root" }, bounds());
    server.endSessions();
    await client.send({ operation: "root" }, bounds());
    expect(server.asked()).toEqual(["token", "root", "root", "token", "root"]);
    expect(tokenOf(server, -1)).toBe("Bearer 00Dexample!a-token-of-this-test-2");
  });

  test("a second time in a row ends the request", async () => {
    const { client, server } = await connected({
      interrupt: ({ operation }) =>
        operation === "root" ? problem(401, "INVALID_SESSION_ID", "Session expired or invalid") : undefined,
    });
    const { kind, message, facts } = await failureOf(client.send({ operation: "root" }, bounds()));
    expect({ kind, message, facts }).toEqual({
      kind: "authentication",
      message:
        "Salesforce gave a token and its API does not take it. Look first whether the app's OAuth settings have the scope Manage user data via APIs (api).",
      facts: { code: "INVALID_SESSION_ID" },
    });
    expect(server.asked()).toEqual(["token", "root", "token", "root"]);
  });

  test("two requests that fail with one token ask for one new one, however far apart their answers are", async () => {
    let late = (): void => undefined;
    const held = new Promise<void>((resolve) => (late = resolve));
    const { client, server } = await connected({
      interrupt: async ({ operation, headers }, nth) => {
        const isStale = String(headers.authorization).endsWith("-1");
        if (operation !== "root" || !isStale || nth === 1) return undefined;
        // The third answer says so once the second one's request has gone out with its new token.
        if (nth === 3) await held;
        return problem(401, "INVALID_SESSION_ID", "Session expired or invalid");
      },
    });
    await client.send({ operation: "root" }, bounds());
    const first = client.send({ operation: "root" }, bounds());
    const second = client.send({ operation: "root" }, bounds());
    await Promise.race([first, second]);
    late();
    await Promise.all([first, second]);
    expect(server.count("token")).toBe(2);
    expect(server.count("root")).toBe(5);
  });

  test("a stop while the new token is asked for sends nothing more", async () => {
    const stop = new AbortController();
    const { client, server } = await connected({
      latencyMs: 5,
      interrupt: ({ operation }, nth) => {
        if (operation === "token" && nth === 2) stop.abort();
        return operation === "root" ? problem(401, "INVALID_SESSION_ID", "Session expired or invalid") : undefined;
      },
    });
    const { kind } = await failureOf(client.send({ operation: "root" }, bounds({ signal: stop.signal })));
    expect(kind).toBe("cancelled");
    await Bun.sleep(40);
    expect(server.asked()).toEqual(["token", "root", "token"]);
  });

  test("another refusal with 401 is no reason for a new token", async () => {
    const { client, server } = await connected({
      interrupt: ({ operation }) => (operation === "root" ? problem(401, "OTHER", "no") : undefined),
    });
    expect((await failureOf(client.send({ operation: "root" }, bounds()))).kind).toBe("authentication");
    expect(server.asked()).toEqual(["token", "root"]);
  });
});

test("the connections of the last four tokens are kept, and those of older ones closed", async () => {
  const { client, server } = await connected();
  for (let each = 0; each < 7; each += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one session after another.
    await client.send({ operation: "root" }, bounds());
    server.endSessions();
  }
  expect(server.count("token")).toBe(7);
  // Well before the server would end an idle one by itself. The one more is of the requests for a token.
  const until = Date.now() + 1_500;
  // oxlint-disable-next-line no-await-in-loop -- asked again until it holds.
  while (server.sockets.open > 5 && Date.now() < until) await Bun.sleep(5);
  expect(server.sockets.open).toBe(5);
});

test("a failed request for a token is told without the secret, whatever words the secret is", async () => {
  const server = await fakeSalesforce({ interrupt: () => "lost" });
  const client = clientAt(server.port, { password: "complete" });
  open.push(client, server);
  const { message } = await failureOf(client.send({ operation: "root" }, bounds()));
  expect(message).toContain("withheld");
  expect(message).not.toContain("complete");
});

test("a close ends the request for a token, and no later request is sent", async () => {
  const { client, server } = await connected({
    interrupt: ({ operation }) => (operation === "token" ? "silent" : undefined),
  });
  const waiting = failureOf(client.send({ operation: "root" }, bounds()));
  await Bun.sleep(20);
  client.close();
  expect((await waiting).kind).toBe("cancelled");
  expect((await failureOf(client.send({ operation: "root" }, bounds()))).message).toBe(
    "The connection was closed before the request was sent.",
  );
  expect(server.asked()).toEqual(["token"]);
});
