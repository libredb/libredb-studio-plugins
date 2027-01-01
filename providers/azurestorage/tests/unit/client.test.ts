/** The client against a fake server on real sockets: what a request holds, and what each way it can fail becomes. */
import { describe, expect, test } from "bun:test";
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import type { AzureRequest } from "../../src/requests";
import type { Entra } from "../../src/token";
import { ACCOUNT, CLIENT_SECRET, ID, KEY, SAS, SIGNATURE, TOKEN, tokenOf } from "../helpers/credentials";
import { type Handler, type Recorded, refusalXml } from "../helpers/fake-azure";
import { bounds, clientOf, refusalOfWork } from "../helpers/served-client";

const CONTAINERS: AzureRequest = { row: "containers", count: 5_000 };
const TABLES: AzureRequest = { row: "tables", count: 1_000 };
const ENTITIES: AzureRequest = { row: "entities", table: "orders", count: 3 };
const one = (requests: readonly Recorded[]): Recorded => {
  expect(requests).toHaveLength(1);
  return requests[0] as Recorded;
};

describe("a request", () => {
  test("for blobs names the version, the date and the sign-in, and its answer is its bytes and headers", async () => {
    const { client, server } = await clientOf();
    const answer = await client.send({ row: "blob", container: "trial", blob: "a/1.csv" }, bounds());
    expect(answer.headers.get("content-length")).toBe("17");
    expect(answer.headers.get("content-type")).toBe("text/csv");
    expect(answer.headers.get("x-ms-meta-source")).toBe("ledger");
    expect(answer.headersCut).toBeFalse();
    const { method, path, headers } = one(server.requests);
    expect([method, path]).toEqual(["HEAD", "/trial/a/1.csv"]);
    expect(headers).toMatchObject({
      "x-ms-version": "2021-12-02",
      "user-agent": "LibreDB-Studio",
      authorization: expect.stringMatching(/^SharedKey devstoreaccount1:[A-Za-z0-9+/]{43}=$/),
      "x-ms-date": expect.stringMatching(/ GMT$/),
    });
  });

  test("for tables asks for JSON with the types, and hands back where the table goes on", async () => {
    const { client, server } = await clientOf();
    const answer = await client.send(ENTITIES, bounds());
    expect(JSON.parse(answer.text).value).toHaveLength(3);
    expect(answer.headers.get("x-ms-continuation-nextrowkey")).toBe("MDAwMDA3");
    const { query, headers } = one(server.requests);
    expect(query).toBe("%24top=3");
    expect(headers).toMatchObject({
      accept: "application/json;odata=minimalmetadata",
      dataserviceversion: "3.0",
      maxdataserviceversion: "3.0",
    });
  });

  test("for a range names the range and the state of the blob", async () => {
    const reply: Handler = { status: 206, body: "0123" };
    const { client, server } = await clientOf({ bytes: reply });
    const request = { row: "bytes", container: "trial", blob: "a", from: 4, to: 7, etag: "0x1" } as const;
    expect((await client.send(request, bounds())).bytes.toString()).toBe("0123");
    expect(one(server.requests).headers).toMatchObject({ "x-ms-range": "bytes=4-7", "if-match": '"0x1"' });
  });

  test("with a SAS has it behind its own query and no other sign-in", async () => {
    const { client, server } = await clientOf({}, { connection: { authMethod: "sas", password: SAS } });
    await client.send(CONTAINERS, bounds());
    const { query, headers } = one(server.requests);
    expect(query).toStartWith("comp=list&maxresults=5000&sv=2021-12-02&ss=bqt&");
    expect(query).toEndWith(`&sig=${encodeURIComponent(SIGNATURE)}`);
    expect(headers).not.toHaveProperty("authorization");
  });

  test("keeps both values of a header that came twice", async () => {
    const { client } = await clientOf({ container: { headers: { "x-ms-meta-a": ["1", "2"] } } });
    const { headers } = await client.send({ row: "container", container: "trial" }, bounds());
    expect(headers.get("x-ms-meta-a")).toBe("1, 2");
  });

  test("whose headers are cut says so", async () => {
    const { client } = await clientOf({ container: { headers: { "x-ms-meta-a": "x".repeat(1_025) } } });
    expect((await client.send({ row: "container", container: "trial" }, bounds())).headersCut).toBeTrue();
  });

  test("longer than an address may be is not sent", async () => {
    const { client, server } = await clientOf();
    const filter = (length: number): AzureRequest => ({ ...ENTITIES, filter: "a".repeat(length) }) as AzureRequest;
    const rest = `/${ACCOUNT}/orders()?%24filter=&%24top=3`.length;
    expect(await refusalOfWork(client.send(filter(16_385 - rest), bounds()))).toMatchObject({
      kind: "refused-before-send",
      message: "The request is longer than 16,384 bytes. Shorten the filter. Nothing was sent.",
    });
    expect(server.requests).toEqual([]);
    await refusalOfWork(client.send(filter(16_384 - rest), bounds()));
    expect(server.requests).toHaveLength(1);
  });
});

describe("a connection to one resource", () => {
  test("asks for no other, and for nothing of the account", async () => {
    const { client, server } = await clientOf({}, { connection: { database: "tables/Orders" } });
    await client.send(ENTITIES, bounds());
    const others: readonly AzureRequest[] = [
      CONTAINERS,
      TABLES,
      { row: "accountInformation" },
      { row: "entities", table: "types", count: 1 },
      { row: "queue", queue: "orders" },
      { row: "peek", queue: "orders", count: 1 },
      { row: "blob", container: "orders", blob: "a" },
    ];
    for (const other of others) {
      // oxlint-disable-next-line no-await-in-loop -- one after another, so a failure names its request.
      expect((await refusalOfWork(client.send(other, bounds()))).message).toBe(
        "This connection reads tables/Orders alone. Nothing was sent.",
      );
    }
    expect(server.asked()).toEqual(["entities"]);
  });
});

describe("the token of an application", () => {
  const signedInAs = (entra: Entra) => ({
    entra,
    options: (read: object) =>
      ({
        ...read,
        signIn: {
          method: "application",
          authority: "login.example",
          tenantId: ID,
          clientId: ID,
          secret: CLIENT_SECRET,
        },
      }) as never,
  });
  const counting = () => {
    let asked = 0;
    const double: Entra = {
      ask: async () => {
        asked += 1;
        const text = JSON.stringify({ token_type: "Bearer", expires_in: 3_600, access_token: tokenOf(`t${asked}`) });
        return { status: 200, text };
      },
      close: () => undefined,
    };
    return { double, count: () => asked };
  };
  const sentWith = (requests: readonly Recorded[]) => requests.map(({ headers }) => headers.authorization);
  const EXPIRED = refusalXml(401, "InvalidAuthenticationInfo", "Lifetime validation failed.");

  test("is asked for once, for the requests of all three services", async () => {
    const { double, count } = counting();
    const { client, server } = await clientOf({}, signedInAs(double));
    await Promise.all([
      client.send(CONTAINERS, bounds()),
      client.send(TABLES, bounds()),
      client.send({ row: "queues", count: 5_000 }, bounds()),
    ]);
    expect(count()).toBe(1);
    expect(sentWith(server.requests)).toEqual(Array(3).fill(`Bearer ${tokenOf("t1")}`));
  });

  test("the service no longer takes is exchanged once, and the request is sent again", async () => {
    const { double, count } = counting();
    const { client, server } = await clientOf(
      {
        containers: ({ headers }) =>
          headers.authorization === `Bearer ${tokenOf("t1")}` ? EXPIRED : { body: "<answer/>" },
      },
      signedInAs(double),
    );
    expect((await client.send(CONTAINERS, bounds())).bytes.toString()).toBe("<answer/>");
    expect(count()).toBe(2);
    expect(sentWith(server.requests)).toEqual([`Bearer ${tokenOf("t1")}`, `Bearer ${tokenOf("t2")}`]);
    await client.send(CONTAINERS, bounds());
    expect(count()).toBe(2);
  });

  test("that is refused a second time ends the request", async () => {
    const { double, count } = counting();
    const { client, server } = await clientOf({ containers: EXPIRED }, signedInAs(double));
    expect(await refusalOfWork(client.send(CONTAINERS, bounds()))).toMatchObject({
      kind: "authentication",
      message:
        "The server refused the application's token. Check that Tenant ID is the directory the account belongs to.",
    });
    expect([server.requests.length, count()]).toEqual([2, 2]);
  });

  test("is not repeated from a text of the server", async () => {
    const { double } = counting();
    const { client } = await clientOf(
      { containers: ({ headers }) => refusalXml(400, "Odd", `you sent ${headers.authorization}`) },
      signedInAs(double),
    );
    const { message } = await refusalOfWork(client.send(CONTAINERS, bounds()));
    expect(message).toBe("(the server's text was withheld because it contained the configured credential)");
  });
});

test("an access token that is refused is not sent again", async () => {
  const { client, server } = await clientOf(
    { containers: refusalXml(401, "InvalidAuthenticationInfo") },
    { options: (read) => ({ ...read, signIn: { method: "token", token: TOKEN } }) },
  );
  expect((await refusalOfWork(client.send(CONTAINERS, bounds()))).message).toStartWith(
    "The server refused the access token.",
  );
  expect(one(server.requests).headers.authorization).toBe(`Bearer ${TOKEN}`);
});

describe("an answer that cannot be taken", () => {
  test("a redirect is not followed", async () => {
    for (const request of [CONTAINERS, TABLES]) {
      // oxlint-disable-next-line no-await-in-loop -- one server at a time, so a failure names its request.
      const { client, server } = await clientOf({
        [request.row]: { status: 307, headers: { location: "http://127.0.0.1:1/?sig=x" } },
      });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await refusalOfWork(client.send(request, bounds()))).toMatchObject({
        kind: "connection",
        message: "The server answered with a redirect, which is not followed. Check Host.",
      });
      expect(server.requests).toHaveLength(1);
    }
  });

  const endless =
    (mib: number): Handler =>
    (_request, response) => {
      response.writeHead(200);
      const piece = Buffer.alloc(1_048_576, 120);
      let sent = 0;
      const more = (): void => {
        for (; sent <= mib && !response.destroyed;) {
          sent += 1;
          if (!response.write(piece)) return void response.once("drain", more);
        }
        response.end();
      };
      more();
      return undefined;
    };

  test.each<[AzureRequest, number, string]>([
    [ENTITIES, 20, " Set a smaller limit, or name the properties in select."],
    [TABLES, 20, ""],
    [{ row: "blobs", container: "trial", count: 9 }, 16, " Set a smaller limit."],
    [{ row: "peek", queue: "jobs", count: 32 }, 4, " Set a smaller limit."],
  ])("%j larger than %d MiB is ended", async (request, mib, less) => {
    const { client } = await clientOf({ [request.row]: endless(mib) });
    expect(await refusalOfWork(client.send(request, bounds()))).toMatchObject({
      kind: "byte-budget-refusal",
      message: `The answer is larger than ${mib} MiB, the most one request may take.${less}`,
    });
  });
});

describe("a request that ends early", () => {
  const stall: Handler = () => undefined;

  test("by its time, which a call of several requests names whole", async () => {
    const { client } = await clientOf({ containers: stall });
    expect(await refusalOfWork(client.send(CONTAINERS, bounds(50)))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second.",
    });
    expect((await refusalOfWork(client.send(CONTAINERS, { ...bounds(50), callMs: 20_000 }))).message).toBe(
      "The server did not answer within 20 seconds.",
    );
  });

  test("before it was sent", async () => {
    const { client, server } = await clientOf();
    expect((await refusalOfWork(client.send(CONTAINERS, { ...bounds(0), callMs: 30_000 }))).message).toBe(
      "The server did not answer within 30 seconds.",
    );
    expect(await refusalOfWork(client.send(CONTAINERS, bounds(5_000, AbortSignal.abort())))).toMatchObject({
      kind: "cancelled",
      message: "The request was cancelled.",
    });
    client.close();
    expect((await refusalOfWork(client.send(CONTAINERS, bounds()))).message).toBe(
      "The connection was closed before the request was sent.",
    );
    expect(server.requests).toEqual([]);
  });

  test("by a cancel, which closes its socket, and the next request is answered", async () => {
    const stop = new AbortController();
    const { client, server } = await clientOf({
      containers: () => {
        stop.abort();
        return undefined;
      },
    });
    expect((await refusalOfWork(client.send(CONTAINERS, bounds(5_000, stop.signal)))).kind).toBe("cancelled");
    await client.send({ row: "container", container: "trial" }, bounds());
    expect(server.sockets).toEqual({ dialled: 2, open: 1 });
  });

  test("by a server that breaks off, and it is not sent again", async () => {
    const { client, server } = await clientOf({ containers: (_request, response) => void response.destroy() });
    const refused = await refusalOfWork(client.send(CONTAINERS, bounds()));
    expect(refused.kind).toBe("connection");
    expect(refused.message).toEndWith(
      ". Check Host, Port and the network path. If the server speaks TLS, choose an SSL mode.",
    );
    expect(server.requests).toHaveLength(1);
  });
});

test("nobody at the port of queues or tables names the port, and no failure holds a secret", async () => {
  const { client } = await clientOf({}, { connection: { port: REFUSED_LOOPBACK_PORT } });
  const at = (request: AzureRequest) => refusalOfWork(client.send(request, bounds()));
  const all = [await at(CONTAINERS), await at({ row: "queues", count: 1 }), await at(TABLES)];
  expect(all.map(({ kind }) => kind)).toEqual(["connection", "connection", "connection"]);
  expect(all[0]!.message).toContain("Check Host, Port and the network path.");
  for (const [at, what, port] of [
    [1, "queues", REFUSED_LOOPBACK_PORT + 1],
    [2, "tables", REFUSED_LOOPBACK_PORT + 2],
  ] as const) {
    expect(all[at]!.message).toBe(
      `No answer from 127.0.0.1:${port}, where the ${what} of Azurite are expected: they stand on the two ports after Port.`,
    );
  }
  for (const { stack } of all) expect(stack).not.toContain(KEY);
});

test("an address in Azure nobody has names the account as what to check", async () => {
  const notFound = Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND", syscall: "getaddrinfo" });
  const nowhere = { lookup: () => (_name: string, _options: unknown, done: (error: Error) => void) => done(notFound) };
  const connection = { host: "myaccount.blob.core.windows.net", password: KEY };
  const client = createClient(
    readConnectionOptions({ connection, tls: { mode: "verify-system" } }),
    nowhere as unknown as SocketEgress,
  );
  const { kind, message } = await refusalOfWork(client.send(CONTAINERS, bounds()));
  client.close();
  expect(kind).toBe("connection");
  expect(message).toStartWith(
    "No address was found for myaccount.blob.core.windows.net. Check the account's name in Host,",
  );
});

test("a server that repeats the sign-in is not quoted, in whatever form it writes it", async () => {
  const escapedOnce = encodeURIComponent(SIGNATURE);
  const small = escapedOnce.replaceAll(/%../g, (escape) => escape.toLowerCase());
  for (const secret of [SIGNATURE, escapedOnce, small, encodeURIComponent(escapedOnce)]) {
    // oxlint-disable-next-line no-await-in-loop -- one server at a time, so a failure names its form.
    const { client } = await clientOf(
      { containers: refusalXml(400, "Odd", `no such thing as sig=${secret}`) },
      { connection: { authMethod: "sas", password: SAS } },
    );
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect((await refusalOfWork(client.send(CONTAINERS, bounds()))).message).toStartWith(
      "(the server's text was withheld",
    );
  }
});
