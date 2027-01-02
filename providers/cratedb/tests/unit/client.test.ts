/** The client over a real socket: what a request looks like on the wire, and what each way to fail is told as. */
import { afterEach, describe, expect, test } from "bun:test";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { type Client, createClient } from "../../src/client";
import { type ConnectionInput, readConnectionOptions } from "../../src/connection-options";
import type { CratedbError } from "../../src/errors";
import { BASIC, PASSWORD, SIGN_IN } from "../helpers/credentials";
import { loopbackEgress, passThroughEgress } from "../helpers/egress";
import { errorAnswer, type FakeServer, fakeServer, type Handler, table } from "../helpers/fake-server";

const closes: (() => unknown)[] = [];
afterEach(async () => {
  await Promise.all(closes.splice(0).map((close) => close()));
});

function clientOf(port: number, connection: Record<string, unknown> = SIGN_IN, more: Partial<ConnectionInput> = {}) {
  const options = readConnectionOptions({ connection: { host: "127.0.0.1", port, ...connection } as never, ...more });
  const client = createClient(options, connection.host === undefined ? passThroughEgress() : loopbackEgress());
  closes.push(() => client.close());
  return client;
}

async function serving(answers: Readonly<Record<string, Handler>> = {}): Promise<FakeServer> {
  const server = await fakeServer({ "SELECT 1": table(["a integer"], [[1]]), ...answers });
  closes.push(() => server.close());
  return server;
}

/** A server that writes `bytes` for the first request of a socket and closes it, or leaves it open. */
async function writing(bytes: string | Buffer, keep = false): Promise<number> {
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.once("data", () => (keep ? socket.write(bytes) : socket.end(bytes)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closes.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

const ONE = { sql: "SELECT 1" };
const bounds = (timeoutMs = 5_000) => ({ signal: new AbortController().signal, timeoutMs });
const partBounds = () => ({ signal: new AbortController().signal, signalUntilSent: new AbortController().signal });

async function failure(work: Promise<unknown>): Promise<CratedbError> {
  return work.then(
    () => {
      throw new Error("nothing was refused");
    },
    (error: unknown) => error as CratedbError,
  );
}

describe("a request", () => {
  test("is one POST with the statement in its body, the sign-in, and no trace of a web page", async () => {
    const server = await serving({ "*": table(["a integer"], [[1]]) });
    const sql = "SELECT 'a+b&c=d#e%20f ü \u{1f600}\n' -- x";
    await clientOf(server.port, { ...SIGN_IN, database: "MySchema" }).send({ sql, args: ["a'b", [1]] }, bounds());
    const [request] = server.requests;
    expect(request).toMatchObject({ method: "POST", address: "/_sql?types=", sent: sql, args: ["a'b", [1]] });
    expect(request?.headers).toMatchObject({
      authorization: `Basic ${BASIC}`,
      accept: "application/json",
      "content-type": "application/json",
      "default-schema": "MySchema",
      "user-agent": "LibreDB-Studio",
      host: `127.0.0.1:${server.port}`,
    });
    const names = Object.keys(request?.headers ?? {});
    expect(names.filter((name) => name === "origin" || name === "referer" || name.startsWith("sec-"))).toEqual([]);
  });

  test("of nobody has no sign-in, and none of a schema the user did not name", async () => {
    const server = await serving();
    await clientOf(server.port, {}).send(ONE, bounds());
    expect(server.requests[0]?.headers).not.toHaveProperty("authorization");
    expect(server.requests[0]?.headers).not.toHaveProperty("default-schema");
    expect(server.requests[0]).toMatchObject({ args: undefined });
  });

  test("through a tunnel names the far end as its host", async () => {
    const server = await serving();
    const client = clientOf(server.port, SIGN_IN, { tunnelFarEnd: { host: "crate.test", port: 4_200 } });
    await client.send(ONE, bounds());
    await client.sendStop(ONE, bounds());
    (await client.sendForParts(ONE, partBounds())).close();
    expect(server.requests.map(({ headers }) => headers.host)).toEqual(Array(3).fill("crate.test:4200"));
  });

  test("gives its connection up where the statement may have changed it, and keeps it otherwise", async () => {
    const server = await serving();
    const client = clientOf(server.port);
    await client.send(ONE, bounds());
    await client.send(ONE, bounds());
    await client.send({ ...ONE, changesSession: true }, bounds());
    await client.send(ONE, bounds());
    expect(server.requests.map(({ socket }) => socket)).toEqual([1, 1, 1, 2]);
  });

  test("is not sent once its time is over", async () => {
    const server = await serving();
    for (const timeoutMs of [0, -5]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect(await failure(clientOf(server.port).send(ONE, bounds(timeoutMs)))).toMatchObject({ kind: "timeout" });
    }
    expect(server.requests).toEqual([]);
  });

  test("that ends a statement waits behind none of the others", async () => {
    const server = await serving({ stuck: () => undefined });
    const client = clientOf(server.port);
    const stuck = Array.from({ length: 6 }, () => failure(client.send({ sql: "stuck" }, bounds(20_000))));
    await client.sendStop(ONE, bounds());
    client.close();
    for (const { kind, message } of await Promise.all(stuck)) {
      expect([kind, message]).toEqual(["connection", "The connection was closed while the request was out."]);
    }
  });
});

test("a close leaves no socket of either kind open", async () => {
  const server = await serving();
  const client = clientOf(server.port);
  await client.send(ONE, bounds());
  await client.sendStop(ONE, bounds());
  expect(server.sockets.open).toBe(2);
  client.close();
  for (let left = 400; server.sockets.open > 0 && left > 0; left -= 1) {
    // oxlint-disable-next-line no-await-in-loop -- one look after the other.
    await Bun.sleep(5);
  }
  expect(server.sockets.open).toBe(0);
});

describe("a failure", () => {
  test.each([
    ["an error with a status", errorAnswer(400, "X[It failed]", 4000), "query", "It failed."],
    ["no JSON", { body: "<html>" }, "connection", undefined],
    [
      "a redirect",
      { status: 302, headers: { location: "http://127.0.0.1:1/" } },
      "connection",
      "The server answered with a redirect, which is not followed",
    ],
    ["an answer too large", { body: `{"x":"${"x".repeat(17 * 1_048_576)}"}` }, "byte-budget-refusal", "larger than 16"],
    ["an answer of too many parts", { body: `[${"0,".repeat(2_000_001)}0]` }, "byte-budget-refusal", "2,000,000"],
  ] as const)("%s", async (_name, answer, kind, sentence) => {
    const server = await serving({ "SELECT 1": answer });
    const client = clientOf(server.port);
    if (sentence === undefined) {
      // What is no JSON is read as no answer of CrateDB by who asked.
      expect((await client.send(ONE, bounds())).body).toBeUndefined();
      return;
    }
    const found = await failure(client.send(ONE, bounds()));
    expect(found).toMatchObject({ kind });
    expect(found.message).toContain(sentence);
    expect(found.message).not.toContain(PASSWORD);
    expect(server.requests).toHaveLength(1);
  });

  test("a server that does not answer in time names what to check, and a cancel is one", async () => {
    const server = await serving({ "SELECT 1": () => undefined });
    const client = clientOf(server.port);
    expect(await failure(client.send(ONE, bounds(80)))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within 1 second. Check Host, Port and the network path.",
      facts: { unsettled: true },
    });
    const controller = new AbortController();
    const waiting = failure(client.send(ONE, { signal: controller.signal, timeoutMs: 5_000 }));
    setTimeout(() => controller.abort(), 30);
    expect(await waiting).toMatchObject({ kind: "cancelled", facts: { unsettled: true } });
    expect(server.requests).toHaveLength(2);
  });

  test("nothing listens", async () => {
    const found = await failure(clientOf(REFUSED_LOOPBACK_PORT).send(ONE, bounds()));
    expect(found).toMatchObject({ kind: "connection", facts: { unsettled: false } });
    expect(found.message).toEndWith("Check Host, Port, SSL / TLS and the network path.");
  });

  test("a port that speaks something else names the ports of CrateDB", async () => {
    const answers = [
      // What the PostgreSQL port and the one between nodes write.
      Buffer.from("E\0\0\0\x5cSFATAL\0VFATAL\0C08P01\0Minvalid length of startup packet\0\0", "latin1"),
      "This is not a HTTP port",
      "SSH-2.0-OpenSSH_9.6\r\n",
    ];
    for (const bytes of answers) {
      // oxlint-disable-next-line no-await-in-loop -- one server after the other.
      const found = await failure(clientOf(await writing(bytes)).send(ONE, bounds()));
      expect(found.message).toBe(
        "The answer is not one of HTTP. Port takes CrateDB's HTTP port, 4200 unless configured otherwise, and neither the PostgreSQL port 5432 nor 4300, the one between nodes.",
      );
    }
  });

  test("an answer that is cut short is never taken for a whole one", async () => {
    const head = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 500\r\n\r\n";
    const found = await failure(clientOf(await writing(`${head}{"cols":[`)).send(ONE, bounds()));
    expect(found).toMatchObject({
      kind: "connection",
      message: "The answer broke off before its end, so the rows shown are not all.",
    });
    expect(await failure(clientOf(await writing("")).send(ONE, bounds()))).toMatchObject({
      kind: "connection",
      facts: { unsettled: true },
    });
  });

  test("an error read in parts is the same as one read whole", async () => {
    const server = await serving({ "SELECT 1": errorAnswer(404, "RelationUnknown[Relation 'a' unknown]", 4041) });
    const client: Client = clientOf(server.port);
    const [whole, parts] = [
      await failure(client.send(ONE, bounds())),
      await failure(client.sendForParts(ONE, partBounds())),
    ];
    expect([parts.kind, parts.message]).toEqual([whole.kind, whole.message]);
  });
});

test("a text of the server is shown without the password in it", () => {
  const client = clientOf(1);
  expect(client.filtered("doc.a")).toBe("doc.a");
  expect(client.filtered(`doc.${PASSWORD}`)).toStartWith("(the server's text was withheld");
  const defect = new Error("another");
  expect(client.worded(defect)).toBe(defect);
});
