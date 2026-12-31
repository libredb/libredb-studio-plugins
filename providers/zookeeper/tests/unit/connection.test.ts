/**
 * One connection: the steps of its open and what each ends with, the order of the answers, the silence of a path, and
 * its end. Every server here is scripted, so that each step fails on its own.
 */
import { describe, expect, test } from "bun:test";
import type { SocketEgress } from "@libredb/provider-sdk/calls";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { openConnection, type OpenTimes } from "../../src/connection";
import { readConnectionOptions } from "../../src/connection-options";
import { egressLookup } from "../../src/egress";
import { loopbackEgress, throwingEgress } from "../helpers/egress";
import { after, clientOf, failure, type LineOptions, readerOf, scripted, until } from "../helpers/line";
import { Nodes, Wire } from "../helpers/nodes";
import { CHALLENGE, greeting, reply, type Script, type Scripted, type Sent } from "../helpers/zookeeper-server";

const USER = { user: "studio", password: "a-password-of-a-test" };
const SASL = { ...USER, signIn: "sasl" };
const NOT_ONE = "The answer is not one of ZooKeeper. Check Host and Port.";
const FAST: OpenTimes = { openMs: 150 };

const at =
  (name: string, answer: (sent: Sent) => Scripted): NonNullable<Script["answers"]> =>
  (sent) =>
    sent.name === name ? answer(sent) : "usual";

/** What the open of a connection to a server of `script` came to. */
async function opened(script: Script, options: LineOptions = {}) {
  const server = await scripted(script);
  const client = clientOf(server.port, options);
  return { server, client, ...(await failure(readerOf(client).sessionTimeout())) };
}

const direct = async (port: number, times: OpenTimes = {}, signal = new AbortController().signal) => {
  const options = readConnectionOptions({ connection: { host: "127.0.0.1", port } });
  const connection = await openConnection(options, egressLookup(loopbackEgress(), "127.0.0.1"), signal, times);
  after(() => connection.close());
  return connection;
};

describe("the open", () => {
  test("asks for a session of 15 seconds, takes what is granted, and reads the root", async () => {
    const { server, message } = await opened({ timeoutMs: 9_000 });
    expect(message).toBe("answered 9000");
    expect(server.received().readInt32BE(16)).toBe(15_000);
    expect(server.names()).toEqual(["exists"]);
  });

  test("takes a greeting that leaves out whether the server only reads", async () => {
    const short = new Wire().int(0).int(4_000).long(1).buffer(Buffer.alloc(16)).frame();
    expect((await opened({ greeting: short })).message).toBe("answered 4000");
  });

  test("fails where the connection ends behind the last answer of the open", async () => {
    const answers = at("exists", ({ xid }) => Buffer.concat([reply(xid, 0, Buffer.alloc(68)), reply(999, 0)]));
    expect(await opened({ answers })).toMatchObject({ kind: "connection", message: NOT_ONE });
  });

  test("goes on where the root may not be read", async () => {
    const nodes = new Nodes().plant("/", { access: [[30, "world", "anyone"]] });
    expect((await opened({ nodes })).message).toBe("answered 15000");
  });

  test("signs in before it asks for anything else, one step after the other", async () => {
    const digest = await opened({}, { connection: USER });
    expect(digest.server.requests.map(({ name }) => name)).toEqual(["auth", "exists"]);
    expect(String(digest.server.requests[0]?.data)).toBe("studio:a-password-of-a-test");
    const sasl = await opened({ sasl: { studio: USER.password } }, { connection: SASL });
    expect(sasl.message).toBe("answered 15000");
    expect(sasl.server.requests.map(({ name }) => name)).toEqual(["sasl", "sasl", "exists"]);
    expect(sasl.server.received().toString("latin1")).not.toContain(USER.password);
  });

  const refused =
    "The server refused the sign-in: the user or the password is wrong, or its zookeeper.fips-mode is on, as it is by default from ZooKeeper 3.9.";
  const token = (sent: Sent, text: string | null) =>
    sent.data?.length === 0
      ? "usual"
      : reply(sent.xid, 0, new Wire().buffer(text === null ? null : Buffer.from(text)).done());
  const refusals: readonly (readonly [string, Script, LineOptions, string, string])[] = [
    [
      "Digest refused",
      { answers: at("auth", ({ xid }) => reply(xid, -115)) },
      { connection: USER },
      "authentication",
      "The server refused the sign-in.",
    ],
    ["a wrong password of SASL", { sasl: { studio: "x" } }, { connection: SASL }, "authentication", refused],
    [
      "a wrong password of SASL where the server asks for one",
      { sasl: {}, answers: at("sasl", (sent) => (sent.data?.length === 0 ? "usual" : reply(sent.xid, -124))) },
      { connection: SASL },
      "authentication",
      refused,
    ],
    [
      "no last token",
      { sasl: {}, answers: at("sasl", (sent) => token(sent, null)) },
      { connection: SASL },
      "authentication",
      refused,
    ],
    [
      "another proof than the right one",
      { sasl: {}, answers: at("sasl", (sent) => token(sent, `rspauth=${"0".repeat(32)}`)) },
      { connection: SASL },
      "authentication",
      "The server did not prove that it knows the password, so the connection was closed. Check Host and Port.",
    ],
    [
      "no SASL on the server",
      {},
      { connection: SASL },
      "authentication",
      "This server offers no SASL sign-in. Choose Digest, or ask for a JAAS configuration on the server.",
    ],
    [
      "two nonces",
      {
        answers: at("sasl", ({ xid }) => reply(xid, 0, new Wire().string(`${CHALLENGE},nonce="b"`).done())),
      },
      { connection: SASL },
      "authentication",
      "The server's challenge is not one of DIGEST-MD5, so it cannot be answered.",
    ],
    [
      "a server that asks for a sign-in",
      { answers: at("exists", ({ xid }) => reply(xid, -124)) },
      {},
      "authentication",
      "The server asks for another way to sign in. Fill in User and Password.",
    ],
    [
      "a server that asks for another sign-in",
      { answers: at("exists", ({ xid }) => reply(xid, -124)) },
      { connection: USER },
      "authentication",
      "The server asks for another way to sign in.",
    ],
    [
      "a reply in the place of the greeting",
      { greeting: reply(0, -119) },
      {},
      "connection",
      "This server has no contact with a majority of its ensemble and serves only read-only clients. Studio does not use that mode.",
    ],
    [
      "a session that only reads",
      { greeting: greeting(9_000, 1) },
      {},
      "connection",
      "This server has no contact with a majority of its ensemble and serves only read-only clients. Studio does not use that mode.",
    ],
    ["no session", { greeting: greeting(0) }, {}, "connection", "The server granted no session."],
    ["another protocol", { greeting: Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n") }, {}, "connection", NOT_ONE],
    [
      "a second frame behind the greeting",
      { greeting: Buffer.concat([greeting(), reply(1, 0)]) },
      {},
      "connection",
      NOT_ONE,
    ],
  ];
  test.each(refusals)("ends at %s", async (_, script, options, kind, message) => {
    const { server, ...told } = await opened(script, options);
    expect({ kind: told.kind, message: told.message } as object).toEqual({ kind, message });
    await until(() => server.open === 0);
    expect(server.names().filter((name) => name !== "exists")).toEqual([]);
  });

  test("ends with a reason from srvr where the server closes without an answer", async () => {
    const closed = await opened({ closesUnanswered: true });
    expect(closed.message).toContain("maxClientCnxns");
    expect(closed.server.dialled).toBe(2);
    const down = await opened({
      closesUnanswered: true,
      state: "This ZooKeeper instance is not currently serving requests\n",
    });
    expect(down.message).toStartWith("This server is up and serves no request now");
    const other = await opened({ closesUnanswered: true, state: "" });
    expect(other.message).toEndWith("or need TLS or another port.");
    const endless = await opened({ closesUnanswered: true, state: "x".repeat(20_000) });
    expect(endless.message).toBe(other.message);
  });

  test("ends where nobody listens, and where the host may not be dialled", async () => {
    expect(await failure(readerOf(clientOf(REFUSED_LOOPBACK_PORT)).sessionTimeout())).toEqual({
      kind: "connection",
      message: `Nothing listens on 127.0.0.1:${REFUSED_LOOPBACK_PORT}: check Host and Port.`,
    });
    const refusal = new Error("This address is blocked.");
    const client = clientOf(1, { egress: throwingEgress(refusal) });
    expect(
      await readerOf(client)
        .sessionTimeout()
        .catch((error: unknown) => error),
    ).toBe(refusal);
  });

  test("ends with the refusal of the host for the address a name resolved to", async () => {
    const refusal = new Error("This address is blocked.");
    const egress: SocketEgress = {
      lookup: () => ((_name: string, _options: unknown, done: (error: Error) => void) => done(refusal)) as never,
    };
    const client = clientOf(1, { egress, connection: { host: "db.example" } });
    expect(
      await readerOf(client)
        .sessionTimeout()
        .catch((error: unknown) => error),
    ).toBe(refusal);
  });

  test.each([
    ["greets", { greeting: null }, {}],
    ["answers Digest", { answers: at("auth", () => "silent") }, { connection: USER }],
    ["answers SASL", { answers: at("sasl", () => "silent") }, { connection: SASL }],
    ["answers the first read", { answers: at("exists", () => "silent") }, {}],
  ] as const)("is over in its time where nobody %s", async (_, script, options) => {
    const { server, kind, message } = await opened(script as Script, { ...options, times: FAST });
    expect([kind, message]).toEqual(["timeout", "The server did not answer in 1 second."]);
    await until(() => server.open === 0);
  });

  test.each([
    ["at the sign-in", { answers: at("auth", () => "close") }, { connection: USER }],
    ["at the first read", { answers: at("exists", () => "close") }, {}],
  ] as const)("ends where the server closes %s", async (_, script, options) => {
    expect((await opened(script as Script, options)).message).toBe("The server closed the connection.");
  });

  test("is ended by its signal, and dials nothing where that fired before", async () => {
    const server = await scripted({ greeting: null });
    const stop = new AbortController();
    const dialled = failure(direct(server.port, {}, stop.signal));
    await until(() => server.connections === 1);
    stop.abort();
    expect(await dialled).toEqual({ kind: "cancelled", message: "The run was stopped." });
    expect(await failure(direct(server.port, {}, stop.signal))).toMatchObject({ kind: "cancelled" });
    expect(server.dialled).toBe(1);
  });
});

describe("the answers", () => {
  const open = async (script: Script, times: OpenTimes = {}) => {
    const server = await scripted(script);
    return { server, connection: await direct(server.port, times) };
  };
  const behindOpen = (answer: (sent: Sent) => Scripted): NonNullable<Script["answers"]> => {
    let first = true;
    return (sent) => {
      if (first) {
        first = false;
        return "usual";
      }
      return answer(sent);
    };
  };

  test("go to the requests in their order, and the one nobody waits for keeps its place", async () => {
    const nodes = new Nodes().plant("/a", { data: "1" }).plant("/b", { data: "2" });
    const { connection } = await open({ nodes });
    const [a, left, b] = ["/a", "/zookeeper", "/b"].map((path) => connection.send({ name: "getData", path }));
    left?.forget();
    expect(String((await a?.answer)?.data)).toBe("1");
    expect(String((await b?.answer)?.data)).toBe("2");
    expect(connection.open).toBe(true);
  });

  test("an event is read past, and a ping's answer comes whenever it comes", async () => {
    const event = new Wire().int(-1).long(-1).int(0).int(3).int(3).string("/a").frame();
    const { connection } = await open({
      answers: behindOpen(({ xid }) => Buffer.concat([event, reply(xid, -101)])),
    });
    expect(await failure(connection.send({ name: "exists", path: "/a" }).answer)).toMatchObject({
      message: "The server answered with the error -101.",
    });
    expect(connection.open).toBe(true);
  });

  const broken: readonly (readonly [string, (sent: Sent) => Buffer])[] = [
    ["another number", ({ xid }) => reply(xid + 1, 0, Buffer.alloc(68))],
    ["the number of a ping that is not out", () => reply(-2, 0)],
    ["a record that ends early", ({ xid }) => reply(xid, 0, Buffer.alloc(67))],
    ["bytes behind the record", ({ xid }) => reply(xid, 0, Buffer.alloc(69))],
    ["a length below a reply's", () => new Wire().int(15).raw(Buffer.alloc(15)).done()],
    ["a negative length", () => new Wire().int(-1).done()],
  ];
  test.each(broken)("%s ends the connection for everyone who waits, and nothing else", async (_, answer) => {
    const { server, connection } = await open({ answers: behindOpen(answer) });
    const asked = [1, 2].map(() => failure(connection.send({ name: "exists", path: "/" }).answer));
    expect(await Promise.all(asked)).toEqual(Array(2).fill({ kind: "connection", message: NOT_ONE }));
    expect(connection.open).toBe(false);
    await until(() => server.open === 0);
  });

  test("an answer above 32 MiB is told to its own request, and the others that the connection is over", async () => {
    const { connection } = await open({ answers: behindOpen(() => new Wire().int(32 * 1_048_576 + 1).done()) });
    const [own, other] = ["/", "/zookeeper"].map((path) => failure(connection.send({ name: "getData", path }).answer));
    expect(await own).toEqual({
      kind: "byte-budget-refusal",
      message: "The answer is larger than 32 MiB, the most one request may take.",
    });
    expect((await other)?.message).toBe("The connection was closed. An answer to another request was too large.");
  });

  test("an answer nobody asked for ends the connection", async () => {
    const { server, connection } = await open({});
    server.send(reply(5, 0));
    await until(() => !connection.open);
    expect(await failure(connection.send({ name: "ping" }).answer)).toEqual({ kind: "connection", message: NOT_ONE });
  });

  test("a request waits for room behind 1,000 others, and is not sent where nobody waits for it by then", async () => {
    const { server, connection } = await open({ answers: behindOpen(() => "silent") });
    const sent = Array.from({ length: 1_002 }, () => connection.send({ name: "exists", path: "/" }));
    expect(sent.filter(({ left }) => left)).toHaveLength(1_000);
    sent[1_000]?.forget();
    await until(() => server.requests.length === 1_001);
    server.send(reply(server.requests[1]?.xid ?? 0, -101));
    await until(() => sent[1_001]?.left === true);
    expect(sent[1_000]?.left).toBe(false);
    await until(() => server.requests.length === 1_002);
  });
});

describe("a quiet connection", () => {
  test("is kept by a ping", async () => {
    const server = await scripted({ timeoutMs: 90 });
    const connection = await direct(server.port);
    await until(() => server.requests.filter(({ name }) => name === "ping").length > 5);
    expect(connection.open).toBe(true);
  });

  test("is ended where nothing comes for the session's time although a ping is out", async () => {
    let silent = false;
    const server = await scripted({ timeoutMs: 300, answers: () => (silent ? "silent" : "usual") });
    const connection = await direct(server.port);
    silent = true;
    const started = performance.now();
    const waits = failure(connection.send({ name: "exists", path: "/" }).answer);
    expect(await waits).toEqual({ kind: "connection", message: "The server stopped answering." });
    const took = performance.now() - started;
    expect(took).toBeGreaterThan(180);
    expect(took).toBeLessThan(450);
  });
});

describe("the close", () => {
  test("ends the session on the server first, and those who wait", async () => {
    const server = await scripted({ answers: ({ path }) => (path === "/slow" ? "silent" : "usual") });
    const connection = await direct(server.port);
    const waits = failure(connection.send({ name: "exists", path: "/slow" }).answer);
    const closing = connection.close();
    expect(await waits).toEqual({ kind: "connection", message: "The connection was closed." });
    await until(() => server.requests.at(-1)?.name === "close");
    // The one that waited was not answered, so the number of the close is another than the oldest one's.
    server.drop();
    await closing;
    expect(connection.open).toBe(false);
    expect(await failure(connection.send({ name: "ping" }).answer)).toMatchObject({ kind: "connection" });
  });

  test("waits a second for a server that does not answer it", async () => {
    const server = await scripted({ answers: at("close", () => "silent") });
    const connection = await direct(server.port);
    const started = performance.now();
    await connection.close();
    expect(performance.now() - started).toBeWithin(950, 1_500);
    await until(() => server.open === 0);
  });
});
