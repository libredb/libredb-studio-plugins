/** The first message and its answers, and the two requests the package has. */
import { afterEach, describe, expect, test } from "bun:test";
import { type ConnectionInput, readConnectionOptions } from "../../src/connection-options";
import { IgniteError } from "../../src/errors";
import { openSession, type Session } from "../../src/session";
import { hastened } from "../helpers/clock";
import { PASSWORD, USER } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import {
  type FakeIgnite,
  type FakeOptions,
  fakeIgnite,
  NODE,
  refusedGreeting,
  uuid,
  WELCOME,
} from "../helpers/fake-ignite";

const servers: FakeIgnite[] = [];
const sessions: Session[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) session.end(new IgniteError("connection", "over"));
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function start(options: FakeOptions = {}): Promise<FakeIgnite> {
  const server = await fakeIgnite(options);
  servers.push(server);
  return server;
}

async function open(server: FakeIgnite, fields: object = {}, signal = AbortSignal.timeout(5_000)): Promise<Session> {
  const connection = { host: "127.0.0.1", port: server.port, ...fields };
  const options = readConnectionOptions({ connection } as ConnectionInput);
  const session = await openSession(options, passThroughEgress(), signal);
  sessions.push(session);
  return session;
}

const failure = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "opened",
    (error: IgniteError) => `${error.kind}: ${error.message}`,
  );
const SIGN_IN = { user: USER, password: PASSWORD };

describe("the first message", () => {
  test("asks for one version, no feature and no user", async () => {
    const server = await start();
    expect((await open(server)).node).toBe(NODE);
    expect(server.greetings.map((message) => message.toString("hex"))).toEqual(["01010007000000020c0100000000"]);
  });

  test("holds the user and the password where there are some", async () => {
    const server = await start({ signIn: SIGN_IN });
    expect((await open(server, SIGN_IN)).node).toBe(NODE);
    expect(server.greetings[0]!.subarray(14).toString()).toContain(PASSWORD);
    expect(server.connections()).toBe(1);
  });
});

describe("an answer to it", () => {
  test.each<readonly [string, object, string]>([
    ["another password", { ...SIGN_IN, password: "another" }, "The server refused the user name or the password."],
    ["no user", {}, "This server asks for a user and a password."],
  ])("refuses %s without a word of what was sent", async (_, fields, sentence) => {
    const server = await start({ signIn: SIGN_IN });
    expect(await failure(open(server, fields))).toBe(`authentication: ${sentence}`);
    expect(server.connections()).toBe(1);
  });

  test("of another version of the protocol names both", async () => {
    const server = await start({ greeting: refusedGreeting([1, 6, 0], "Unsupported version.", 1) });
    expect(await failure(open(server))).toBe(
      "connection: This server speaks version 1.6.0 of the client protocol and this package 1.7.0, which Apache Ignite has since 2.9.",
    );
  });

  // A server that fails before it read the version states none.
  test.each<readonly [number, number, number]>([
    [1, 7, 0],
    [0, 0, 0],
  ])("with another refusal repeats its words without the password (%i.%i.%i)", async (major, minor, patch) => {
    const server = await start({
      greeting: refusedGreeting([major, minor, patch], `Too many clients for ${PASSWORD}`, 1),
    });
    const told = await failure(open(server, SIGN_IN));
    expect(told).toStartWith("connection: The server refused it.");
    expect(told).not.toContain(PASSWORD);
  });

  test.each<readonly [string, Buffer]>([
    ["that ends early", WELCOME.subarray(0, 20)],
    ["with bytes behind it", Buffer.concat([WELCOME, Buffer.from([0])])],
    ["without the features", Buffer.concat([Buffer.from([1]), uuid(NODE)])],
    ["without the node", Buffer.concat([WELCOME.subarray(0, 7), Buffer.from([101])])],
    ["with another value than a node", Buffer.concat([WELCOME.subarray(0, 7), Buffer.from([12]), WELCOME.subarray(8)])],
  ])("%s is not read as a welcome", async (_, greeting) => {
    const server = await start({ greeting });
    expect(await failure(open(server))).toBe("connection: Ignite sent a message this package cannot read.");
  });

  test("that never comes is told by the call's end, and a closed connection with what may be the reason", async () => {
    const silent = await start({ greeting: "silence" });
    expect(await failure(open(silent, {}, AbortSignal.timeout(50)))).toBe(
      "timeout: The server did not answer within the time of the call.",
    );
    expect(await hastened(8_000, () => failure(open(silent)))).toBe(
      "connection: The server did not answer in time. Check Host and Port.",
    );
    const closing = await start({ greeting: "close" });
    expect(await failure(open(closing))).toStartWith(
      "connection: The server closed the connection without an answer. Reasons can be a port of Apache Ignite 3",
    );
  });
});

test("a call that ends just as its socket opens is over, and one that ends later leaves the connection", async () => {
  const server = await start({ answer: () => ({ columns: ["N"], rows: [[1]] }) });
  const controller = new AbortController();
  const { signal } = controller;
  const remove = signal.removeEventListener.bind(signal);
  // The dial lets go of the signal as its last step, and nobody listens to it in that moment.
  signal.removeEventListener = (...args: Parameters<typeof remove>) => {
    remove(...args);
    controller.abort();
  };
  expect(await failure(open(server, {}, signal))).toBe("cancelled: The call was cancelled.");
  const later = new AbortController();
  const session = await open(server, {}, later.signal);
  later.abort();
  expect((await session.statement("SELECT 1", { partRows: 1 })).columns).toEqual(["N"]);
});

describe("a statement", () => {
  test("is sent with its schema and its rows a part, and its parts are asked for by its cursor", async () => {
    const server = await start({ answer: () => ({ columns: ["N"], rows: [[1], [2], [3]] }) });
    const session = await open(server, { database: "personCache" });
    let sent = 0;
    const answer = await session.statement("SELECT N FROM T", { partRows: 2, sent: () => (sent += 1) });
    expect(server.asked).toEqual([{ sql: "SELECT N FROM T", schema: "personCache", partRows: 2, connection: 1 }]);
    expect([sent, answer.columns, answer.cursor]).toEqual([1, ["N"], BigInt(7)]);
    expect(answer.part.i32()).toBe(2);
    expect((await session.next(answer.cursor)).i32()).toBe(1);
  });

  test("that is refused leaves the connection as it is", async () => {
    const server = await start({
      answer: ({ sql }) => (sql === "A" ? { status: 1, message: "42000: Table doesn't exist: X" } : { changed: 1 }),
    });
    const session = await open(server);
    expect(await failure(session.statement("A", { partRows: 1 }))).toBe(
      "query: The table X does not exist. A name without quotes is read in capitals.",
    );
    expect((await session.statement("B", { partRows: 1 })).columns).toEqual(["UPDATED"]);
  });

  test("whose answer names no column or too many ends the connection", async () => {
    for (const count of [0, 10_001]) {
      const columns = Array.from({ length: count }, () => "a");
      // oxlint-disable-next-line no-await-in-loop -- one server after the other.
      const session = await open(await start({ answer: () => ({ columns, rows: [] }) }));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await failure(session.statement("A", { partRows: 1 }))).toBe(
        "connection: Ignite sent a message this package cannot read.",
      );
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await failure(session.next(BigInt(1)))).toStartWith("connection: ");
    }
  });
});
