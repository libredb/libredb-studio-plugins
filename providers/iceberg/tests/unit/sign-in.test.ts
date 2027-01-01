/** What the token's server is asked, what becomes of its answers, and that a refused secret is not sent again. */
import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import type { ClientCredentials } from "../../src/connection-options";
import { readConnectionOptions } from "../../src/connection-options";
import { createTokens } from "../../src/sign-in";
import { type Catalog, catalogServer, type TakeOver } from "../helpers/catalog-server";
import { CLIENT_ID, CLIENT_SECRET, WITH_OAUTH } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";

let server: Catalog;
beforeEach(async () => {
  server = await catalogServer();
});
afterEach(async () => {
  setSystemTime();
  await server.close();
});
afterAll(() => setSystemTime());

const signal = () => new AbortController().signal;

function tokensOf(connection: object = {}) {
  const given = { host: "127.0.0.1", port: server.port, ...WITH_OAUTH, ...connection };
  return createTokens(readConnectionOptions({ connection: given }).signIn as ClientCredentials, passThroughEgress());
}

/** What a sign-in with a secret of its own is refused with, so that no test waits for another's. */
async function refusedWith(answer: ReturnType<TakeOver>, connection: object = {}): Promise<string> {
  server.take = () => answer;
  const tokens = tokensOf(connection);
  try {
    return await tokens.get(signal());
  } catch (error) {
    return (error as Error).message;
  } finally {
    tokens.close();
  }
}

test("the form holds the client, the secret and the scope, and goes to the catalog's own address", async () => {
  const tokens = tokensOf({ oauthScope: "PRINCIPAL_ROLE:ALL", apiPath: "/api/catalog" });
  server.take = ({ path }) =>
    path === "/api/catalog/v1/oauth/tokens" ? { body: { access_token: "a-token" } } : undefined;
  expect(await tokens.get(signal())).toBe("a-token");
  const [request] = server.requests;
  expect(request?.method).toBe("POST");
  expect(request?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
  expect(Object.fromEntries(new URLSearchParams(request?.text))).toEqual({
    grant_type: "client_credentials",
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    scope: "PRINCIPAL_ROLE:ALL",
  });
  expect(tokens.forms()).toContain("a-token");
  tokens.close();
});

test("another address is asked under Token URL", async () => {
  const other = await catalogServer();
  const tokens = tokensOf({ tokenUrl: `http://127.0.0.1:${other.port}/realms/lake/token` });
  other.take = () => ({ body: { access_token: "a-token", token_type: "Bearer", expires_in: 60 } });
  expect(await tokens.get(signal())).toBe("a-token");
  expect([other.asked(), server.asked()]).toEqual([["POST /realms/lake/token"], []]);
  tokens.close();
  await other.close();
});

test("the host of Token URL is asked of the egress service", async () => {
  const egress = passThroughEgress();
  const given = { host: "127.0.0.1", ...WITH_OAUTH, tokenUrl: `http://localhost:${server.port}/token` };
  const tokens = createTokens(readConnectionOptions({ connection: given }).signIn as ClientCredentials, egress);
  server.take = () => ({ body: { access_token: "a-token" } });
  expect(await tokens.get(signal())).toBe("a-token");
  tokens.close();
  expect(egress.asked).toEqual(["localhost"]);
});

test("an address of Token URL that gives no token is the one to look at", async () => {
  const tokenUrl = `http://127.0.0.1:${server.port}/wrong`;
  const message = await refusedWith({ status: 404, body: "" }, { apiPath: "/other", tokenUrl });
  expect(message).toBe("No token is given at this address. Check Token URL.");
});

test("a catalog that has no such route is not told as a busy one", async () => {
  const message = await refusedWith({ status: 501, body: { error: "NotImplemented" } });
  expect(message).toBe("No token is given at this address. Check Host, Port and Path prefix, or set Token URL.");
});

describe("an answer without a token", () => {
  const NO_TOKEN = "No token is given at this address. Check Host, Port and Path prefix, or set Token URL.";

  test.each([
    [
      { status: 400, body: { error: "invalid_scope", error_description: "x" } },
      "The scope is refused. Apache Polaris needs PRINCIPAL_ROLE:ALL, or the name of a role as PRINCIPAL_ROLE:name.",
    ],
    [
      { status: 400, body: { error: "invalid_request", error_description: `no ${CLIENT_SECRET}` } },
      "The sign-in was refused: ",
    ],
    [{ status: 404, body: { error: "Not Found" } }, NO_TOKEN],
    [{ body: "<html></html>" }, NO_TOKEN],
    [{ body: "" }, NO_TOKEN],
    [{ body: {} }, NO_TOKEN],
    [{ body: { access_token: "a b" } }, NO_TOKEN],
    [{ body: { access_token: "a", token_type: "mac" } }, NO_TOKEN],
    [{ body: { access_token: "a", expires_in: 0 } }, NO_TOKEN],
    [{ body: { access_token: "a", expires_in: "soon" } }, NO_TOKEN],
    [{ body: "[".repeat(1_000) }, NO_TOKEN],
    [
      { status: 302, headers: { location: "https://login.example/" } },
      "No token was given. The server answered with a redirect",
    ],
  ])("is told for what it is: %j", async (answer, sentence) => {
    const message = await refusedWith(answer);
    expect(message).toStartWith(sentence);
    expect(message).not.toContain(CLIENT_SECRET);
  });

  test("that is too large is left", async () => {
    expect(await refusedWith({ body: "x".repeat(70_000) })).toStartWith("No token was given.");
  });

  test("is not kept: the next call asks again", async () => {
    const tokens = tokensOf();
    server.take = () => ({ status: 500, body: "" });
    await expect(tokens.get(signal())).rejects.toThrow();
    server.take = undefined;
    expect(await tokens.get(signal())).toStartWith("issued-token-1");
    tokens.close();
  });
});

describe("a refused secret", () => {
  const WRONG = "The client ID or the client secret is wrong.";
  const NOT_SENT = `Nothing was sent: this secret is tried again in 10 minutes at the earliest, so that the server does not lock the client. ${WRONG}`;
  const wait = (minutes: number) => setSystemTime(new Date(Date.now() + minutes * 60_000));

  test("is not sent again by any session, for ten minutes, then thirty, then an hour", async () => {
    const wrong = { password: "wrong-secret-of-the-first" };
    const asked = async () => {
      const tokens = tokensOf(wrong);
      const message = await tokens.get(signal()).catch((error: Error) => error.message);
      tokens.close();
      return [message, server.requests.length];
    };
    setSystemTime(new Date("2027-01-01T00:00:00Z"));
    expect(await asked()).toEqual([WRONG, 1]);
    expect(await asked()).toEqual([NOT_SENT, 1]);
    wait(11);
    expect(await asked()).toEqual([WRONG, 2]);
    wait(29);
    expect((await asked())[0]).toStartWith("Nothing was sent: this secret is tried again in a minute");
    wait(2);
    expect(await asked()).toEqual([WRONG, 3]);
    wait(59);
    expect((await asked())[1]).toBe(3);
  });

  test("holds back no other secret, and no other client", async () => {
    await expect(tokensOf({ password: "wrong-secret-of-the-second" }).get(signal())).rejects.toThrow(WRONG);
    expect(await tokensOf().get(signal())).toStartWith("issued-token");
    expect(server.requests).toHaveLength(2);
  });

  test("is sent once where sessions come together", async () => {
    const wrong = { password: "wrong-secret-of-the-third" };
    const all = await Promise.allSettled(Array.from({ length: 6 }, () => tokensOf(wrong).get(signal())));
    expect(all.map(({ status }) => status)).toEqual(Array(6).fill("rejected"));
    expect(server.requests).toHaveLength(1);
  });

  test("is not one that a server in trouble did not take", async () => {
    server.take = () => ({ status: 503, body: "" });
    const same = { password: "a-secret-of-the-fourth" };
    for (let time = 1; time <= 3; time += 1) {
      // oxlint-disable-next-line no-await-in-loop -- each is asked after the one before it failed.
      await expect(tokensOf(same).get(signal())).rejects.toThrow(
        "The server that gives the tokens takes no request at this moment.",
      );
      expect(server.requests).toHaveLength(time);
    }
  });
});
