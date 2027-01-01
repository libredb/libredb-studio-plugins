/** The one sender: its time, its sign-in, what it refuses of an answer, and what becomes of a connection that fails. */
import { afterEach, describe, expect, test } from "bun:test";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { type Catalog, catalogServer, type TakeOver } from "../helpers/catalog-server";
import {
  ACCESS_KEY_ID,
  CLIENT_SECRET,
  SECRET_ACCESS_KEY,
  TOKEN,
  WITH_AWS,
  WITH_OAUTH,
  WITH_TOKEN,
} from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import { table } from "../helpers/metadata";
import { until } from "../helpers/until";

const closing: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) {
    // oxlint-disable-next-line no-await-in-loop -- a client is closed before its server.
    await close();
  }
});

const CONFIG = { name: "config" } as const;
const TABLE = { name: "table", namespace: ["shop"], table: "orders", snapshots: "all" } as const;

async function started(take?: TakeOver, connection: object = {}, more: Partial<Catalog> = {}) {
  const server = Object.assign(await catalogServer(), { take, ...more });
  closing.push(() => server.close());
  const egress = passThroughEgress();
  const options = readConnectionOptions({ connection: { host: "127.0.0.1", port: server.port, ...connection } });
  const client = createClient(options, egress);
  closing.push(() => client.close());
  const send = (
    request: Parameters<typeof client.send>[0] = CONFIG,
    timeoutMs = 20_000,
    signal = new AbortController().signal,
  ) => client.send(request, { signal, timeoutMs });
  return { server, client, egress, send };
}

test("through a tunnel each server is asked by its own name, and the signature is for it", async () => {
  const tunnelFarEnd = { host: "lake.example.com", port: 8181 };
  for (const connection of [WITH_OAUTH, WITH_AWS]) {
    // oxlint-disable-next-line no-await-in-loop -- one server after another.
    const server = await catalogServer();
    const given = { host: "127.0.0.1", port: server.port, ...connection };
    const egress = passThroughEgress();
    const client = createClient(readConnectionOptions({ connection: given, tunnelFarEnd }), egress);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await client.send(CONFIG, { signal: new AbortController().signal, timeoutMs: 20_000 });
    client.close();
    expect(new Set(server.requests.map(({ headers }) => headers.host))).toEqual(new Set(["lake.example.com:8181"]));
    expect(new Set(egress.asked)).toEqual(new Set(["127.0.0.1"]));
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await server.close();
  }
});

describe("a request", () => {
  test("is sent once, in the clear, with the headers of the package alone", async () => {
    const { server, send, egress } = await started();
    const { body, bytes, parts } = await send();
    expect(body).toEqual({ defaults: {}, overrides: { prefix: "lake" } });
    expect([bytes > 0, parts]).toEqual([true, 4]);
    expect(server.asked()).toEqual(["GET /v1/config"]);
    expect(server.requests[0]?.headers).toMatchObject({
      accept: "application/json",
      "accept-encoding": "identity",
      "user-agent": "LibreDB-Studio",
    });
    for (const name of ["authorization", "x-iceberg-access-delegation", "cookie"]) {
      expect([name, server.requests[0]?.headers[name]]).toEqual([name, undefined]);
    }
    expect(egress.asked).toEqual(["127.0.0.1"]);
  });

  test("goes to the catalog's own address once its configuration is known", async () => {
    const { server, client, send } = await started();
    client.use({ prefix: "a/b", separator: ".", listsViews: true });
    await send({ name: "namespace", namespace: ["x", "y"] }).catch(() => undefined);
    expect(server.asked()).toEqual(["GET /v1/a/b/namespaces/x.y"]);
    expect(client.canAsk({ name: "namespace", namespace: ["x.y"] })).toBe(false);
    expect(client.canAsk({ name: "namespace", namespace: ["x", "y"] })).toBe(true);
  });

  test("ends with its time, its signal or the client", async () => {
    const { client, send } = await started(() => null);
    await expect(send(CONFIG, 0.5)).rejects.toMatchObject({ kind: "timeout" });
    await expect(send(CONFIG, 120)).rejects.toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
    });
    await expect(send(CONFIG, 0)).rejects.toMatchObject({ message: "No time was left to send the request." });
    const stop = new AbortController();
    const stopped = send(CONFIG, 20_000, stop.signal);
    stop.abort();
    await expect(stopped).rejects.toMatchObject({ kind: "cancelled", message: "The request was cancelled." });
    const closed = send();
    client.close();
    await expect(closed).rejects.toMatchObject({ message: "The connection was closed before the server answered." });
    await expect(send()).rejects.toMatchObject({ message: "The connection was closed before the request was sent." });
  });

  test("does not follow a redirect, which could take the token elsewhere", async () => {
    const { server, send } = await started(() => ({ status: 307, headers: { location: "/v1/other" } }), WITH_TOKEN);
    await expect(send()).rejects.toMatchObject({
      kind: "connection",
      message:
        "The server answered with a redirect, which is not followed, so that no secret goes to another address. Enter the final address.",
    });
    expect(server.requests).toHaveLength(1);
  });

  test("says where to look when nothing answers", async () => {
    const { server, send } = await started();
    await server.close();
    await expect(send()).rejects.toMatchObject({
      kind: "connection",
      message: expect.stringContaining("Check Host, Port and the network path."),
    });
  });
});

describe("an answer", () => {
  const refused = async (take: TakeOver, request: typeof TABLE | typeof CONFIG = CONFIG) => {
    const { send } = await started(take);
    return send(request).then(
      () => "answered",
      ({ message }: Error) => message,
    );
  };

  test("is refused where it is no JSON, half of one or packed", async () => {
    const notIceberg = "The answer is not one of an Iceberg REST catalog. Check Host, Port and Path prefix.";
    expect(await refused(() => ({ body: "<html></html>" }))).toBe(notIceberg);
    expect(await refused(() => ({ body: '{"defaults":{},"overr' }))).toBe(notIceberg);
    expect(await refused(() => ({ body: "{}", headers: { "content-encoding": "gzip" } }))).toBe(notIceberg);
  });

  test("is refused where it nests too deep or holds too many values", async () => {
    expect(await refused(() => ({ body: "[".repeat(5_000) }))).toBe(
      "The answer nests deeper than 128 levels, the most one request may take.",
    );
    const many = `[${"0,".repeat(750_000)}0]`;
    expect(await refused(() => ({ body: many }))).toBe(
      "The answer holds more than 750,000 values, the most one request may take.",
    );
    expect(await refused(() => ({ body: many }), TABLE)).toStartWith("The metadata of this table is larger than");
  });

  test("is refused where it is larger than 24 MiB", async () => {
    const most = 24 * 1_048_576;
    const texts = (size: number) => () => ({ body: `"${"x".repeat(size - 2)}"` });
    expect(await refused(texts(most))).toBe("answered");
    expect(await refused(texts(most + 1))).toMatch(/larger than 24 MiB/);
  });

  test("that breaks off is a failure of the connection", async () => {
    const message = await refused((_, response) => {
      response.writeHead(200, { "content-length": "100" });
      response.write('{"defaults"');
      setTimeout(() => response.destroy(), 20);
      return null;
    });
    expect(message).toEndWith("Check Host, Port and the network path.");
  });
});

describe("a secret", () => {
  test("of an answer is not handed on, whichever sign-in it is of", async () => {
    const shows = async (secret: string, connection: object) => {
      const { send } = await started(() => ({ body: { note: `it is ${secret}` } }), connection);
      return send().then(
        () => "answered",
        ({ message }: Error) => message,
      );
    };
    const refusal = "The catalog's answer repeats a secret of this connection, so it is not shown.";
    expect(await shows(TOKEN, WITH_TOKEN)).toBe(refusal);
    expect(await shows(SECRET_ACCESS_KEY, WITH_AWS)).toBe(refusal);
    const session = "test-session-token-9c1e";
    expect(await shows(session, { ...WITH_AWS, sessionToken: session, allowInsecureAuth: true })).toBe(refusal);
    expect(await shows("something", WITH_TOKEN)).toBe("answered");
  });

  test("of client credentials, or a token they gave, is not handed on", async () => {
    const { server, send } = await started(undefined, WITH_OAUTH);
    await send();
    const [token = ""] = server.tokens;
    for (const secret of [CLIENT_SECRET, token]) {
      server.take = () => ({ body: { note: secret } });
      // oxlint-disable-next-line no-await-in-loop -- each answer repeats another secret.
      await expect(send()).rejects.toThrow("repeats a secret of this connection");
      server.take = () => ({ status: 500, body: { error: { type: "X", message: `it was ${secret}` } } });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await expect(send()).rejects.not.toThrow(secret);
    }
  });

  test("is in no request where it need not be", async () => {
    const { server, send } = await started(undefined, WITH_AWS);
    await send();
    const text = JSON.stringify(server.requests);
    expect(text).toContain(`AWS4-HMAC-SHA256 Credential=${ACCESS_KEY_ID}/`);
    expect(text).not.toContain(SECRET_ACCESS_KEY);
    const other = await started(undefined, WITH_OAUTH);
    await other.send();
    const [token, config] = other.server.requests;
    expect(token?.text).toContain(CLIENT_SECRET);
    expect(token?.headers.authorization).toBeUndefined();
    expect(JSON.stringify(config)).not.toContain(CLIENT_SECRET);
    expect(config?.headers.authorization).toBe(`Bearer ${other.server.tokens[0]}`);
  });
});

describe("client credentials", () => {
  test("one token serves calls that come together, and a walk of them", async () => {
    const { server, send } = await started(undefined, WITH_OAUTH);
    await Promise.all(Array.from({ length: 8 }, () => send()));
    expect(server.tokens).toHaveLength(1);
    expect(server.requests).toHaveLength(9);
  });

  test("a token that is refused is asked for once more, and not twice", async () => {
    const { server, send } = await started(undefined, WITH_OAUTH);
    server.accepts = () => false;
    await expect(send()).rejects.toMatchObject({
      kind: "authentication",
      message:
        "The catalog refused the token that the sign-in gave. Check Scope, and whether this catalog takes the tokens of Token URL.",
    });
    expect(server.tokens).toHaveLength(2);
    expect(server.requests).toHaveLength(4);
  });

  test("a token is not asked for again where the sign-in may not do something", async () => {
    const { server, send } = await started(undefined, WITH_OAUTH);
    await send();
    server.take = () => ({ status: 403, body: { error: { message: "no", type: "ForbiddenException", code: 403 } } });
    await expect(send()).rejects.toMatchObject({ kind: "permission" });
    expect(server.asked()).toEqual(["POST /v1/oauth/tokens", "GET /v1/config", "GET /v1/config"]);
  });

  test("a token is asked for again before its end", async () => {
    const { server, send } = await started(undefined, WITH_OAUTH, { expiresIn: "0.4" });
    await send();
    await send();
    expect(server.tokens).toHaveLength(1);
    await Bun.sleep(300);
    await send();
    expect(server.tokens).toHaveLength(2);
  });

  test("a call that is stopped while it waits for the token leaves the others their own", async () => {
    const held = Promise.withResolvers<void>();
    const { server, send } = await started(undefined, WITH_OAUTH);
    server.take = ({ path }) => (path === "/v1/oauth/tokens" ? held.promise.then(() => undefined as never) : undefined);
    const stop = new AbortController();
    const stopped = send(CONFIG, 20_000, stop.signal);
    const other = send();
    await until(() => server.requests.length === 1);
    stop.abort();
    await expect(stopped).rejects.toMatchObject({ kind: "cancelled" });
    held.resolve();
    expect(await other).toHaveProperty("body");
    expect(server.tokens).toHaveLength(1);
  });
});

test("the largest answers are read whole", async () => {
  const { send, client } = await started(undefined, {}, { world: { shop: { tables: { orders: table(5_000) } } } });
  client.use({ prefix: "lake", separator: "%1F", listsViews: true });
  const { body } = await send(TABLE);
  expect((body as { metadata: { snapshots: unknown[] } }).metadata.snapshots).toHaveLength(5_000);
});
