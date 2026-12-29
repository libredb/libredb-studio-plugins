/** The TCP transports: SASL PLAIN and NOSASL, each against a server in the test process. */
import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import type { ConnectionInput } from "../../src/connection-options";
import { ConnectionLostError, HiveError, MalformedError } from "../../src/errors";
import { decodeReply, encodeCall } from "../../src/thrift/codec";
import { connect, MESSAGE_MAX_BYTES } from "../../src/transport";
import { endpointAt, LOOPBACK_EGRESS } from "../helpers/endpoint";
import { type HiveServer, type HiveServerOptions, saslAnswer, startHiveServer } from "../helpers/hive-server";
import { wireMessage } from "../helpers/wire";

const servers: { stop(): Promise<void> }[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

async function started(options: Partial<HiveServerOptions>): Promise<HiveServer> {
  const server = await startHiveServer({ answer: () => [[1, { i32: 1 }]], ...options });
  servers.push(server);
  return server;
}

/** A listener that does with each socket what `serve` says. */
async function listening(serve: (socket: Socket) => void): Promise<number> {
  const server: Server = createServer((socket) => {
    socket.on("error", () => {});
    serve(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push({ stop: () => new Promise((resolve) => void server.close(() => resolve())) });
  return (server.address() as AddressInfo).port;
}

const LOGIN: ConnectionInput["connection"] = { user: "alice", password: "pass-of-alice" };
const NO_LOGIN: ConnectionInput["connection"] = { thriftAuth: "none" };
const time = (ms = 5_000) => AbortSignal.timeout(ms);
const CALL = encodeCall("Call", 1, []);

const opened = (port: number, connection: ConnectionInput["connection"], signal = time()) =>
  connect(endpointAt(port, connection), LOOPBACK_EGRESS, signal);

async function failure(work: Promise<unknown>): Promise<HiveError> {
  const error = await work.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof HiveError)) throw new Error(`expected a failure of the package, got ${String(error)}`);
  return error;
}

describe("the login", () => {
  test("PLAIN carries the user and the password, and an empty one as the word anonymous", async () => {
    const server = await started({});
    (await opened(server.port, LOGIN)).close();
    (await opened(server.port, {})).close();
    expect(server.logins).toEqual([
      { user: "alice", password: "pass-of-alice" },
      { user: "anonymous", password: "anonymous" },
    ]);
  });

  test("the answer to a login is read from chunks of one byte", async () => {
    const answer = saslAnswer(5, "welcome");
    const port = await listening((socket) => {
      socket.setNoDelay(true);
      socket.once("data", async () => {
        for (const byte of answer) {
          socket.write(Buffer.of(byte));
          // oxlint-disable-next-line no-await-in-loop -- one byte follows another.
          await Bun.sleep(1);
        }
      });
    });
    const transport = await opened(port, LOGIN);
    expect(transport.closed).toBe(false);
    transport.close();
  });

  test.each([
    ["a refused password", saslAnswer(3, "Error validating the login"), "authentication", "refused the user"],
    ["an error of the login", saslAnswer(4, "Error validating the login"), "authentication", "refused the user"],
    ["a server without PLAIN", saslAnswer(3, "Unsupported mechanism type PLAIN"), "config", "Kerberos"],
    ["a closed connection", "close", "authentication", "Impala does this for a wrong user or password"],
    ["an HTTP server", Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n"), "config", "This port speaks HTTP"],
    ["a server with TLS", Buffer.of(0x15, 3, 3, 0, 2, 2, 0x0a), "connection", "The server expects TLS"],
    ["another protocol", Buffer.from("SSH-2.0-other\r\n"), "connection", "not HiveServer2's protocol"],
  ] as const)("%s is named", async (_label, answer, kind, words) => {
    const server = await started({ login: () => answer });
    const error = await failure(opened(server.port, LOGIN));
    expect(error.kind).toBe(kind);
    expect(error.message).toContain(words);
    expect(error.message).not.toContain("pass-of-alice");
  });

  test("an answer to a login that states more than 64 KiB is refused on its length", async () => {
    const stated = Buffer.of(3, 0, 1, 0, 1);
    const server = await started({ login: () => stated });
    expect(await failure(opened(server.port, LOGIN))).toBeInstanceOf(MalformedError);
  });

  test("an answer to a login that asks for more is refused, since PLAIN has one step", async () => {
    const server = await started({ login: () => saslAnswer(2) });
    expect(await failure(opened(server.port, LOGIN))).toBeInstanceOf(MalformedError);
  });

  test("a call that is stopped during the login ends at once as stopped", async () => {
    const server = await started({ login: () => "hold" });
    const controller = new AbortController();
    const waiting = failure(opened(server.port, LOGIN, controller.signal));
    setTimeout(() => controller.abort(), 20);
    expect((await waiting).kind).toBe("cancelled");
  });
});

describe.each([
  ["with a login", "sasl", LOGIN],
  ["without a login", "nosasl", NO_LOGIN],
] as const)("messages %s", (_label, mode, connection) => {
  test("an answer comes back whole, and a second call waits for the first", async () => {
    let running = 0;
    let most = 0;
    const server = await started({
      mode,
      async answer() {
        running += 1;
        most = Math.max(most, running);
        await Bun.sleep(10);
        running -= 1;
        return [[1, { string: "x".repeat(200_000) }]];
      },
    });
    const transport = await opened(server.port, connection);
    const answers = await Promise.all([transport.call(CALL, time()), transport.call(CALL, time())]);
    for (const answer of answers) expect(decodeReply(answer, "Call", 1).struct(0)?.text(1)).toHaveLength(200_000);
    expect(most).toBe(1);
    transport.close();
  });

  test("a closed connection fails the call that waits, and every later one", async () => {
    const server = await started({ mode, answer: () => "close" });
    const transport = await opened(server.port, connection);
    expect(await failure(transport.call(CALL, time()))).toBeInstanceOf(ConnectionLostError);
    expect(transport.closed).toBe(true);
    expect(await failure(transport.call(CALL, time()))).toBeInstanceOf(ConnectionLostError);
  });

  test("a stopped call ends at once and holds the transport, whose socket stays open until it is closed", async () => {
    const server = await started({ mode, answer: () => "hold" });
    const transport = await opened(server.port, connection);
    const controller = new AbortController();
    const waiting = failure(transport.call(CALL, controller.signal));
    while (server.calls.length === 0) await Bun.sleep(1);
    controller.abort();
    expect((await waiting).kind).toBe("cancelled");
    expect([transport.held, transport.closed, server.connections.open]).toEqual([true, false, 1]);
    expect(await failure(transport.call(CALL, time()))).toBeInstanceOf(ConnectionLostError);
    transport.close();
    while (server.connections.open > 0) await Bun.sleep(1);
  });

  test("a call that is stopped while it waits for another is answered at once, and nothing of it is sent", async () => {
    const answered = Promise.withResolvers<void>();
    const server = await started({
      mode,
      async answer() {
        await answered.promise;
        return [[1, { i32: 1 }]];
      },
    });
    const transport = await opened(server.port, connection);
    const first = transport.call(CALL, time());
    const controller = new AbortController();
    const second = failure(transport.call(CALL, controller.signal));
    const third = transport.call(CALL, time());
    while (server.calls.length === 0) await Bun.sleep(1);
    controller.abort();
    expect(await second).toMatchObject({ name: "UnsentError", kind: "cancelled" });
    // The third still waits for the first.
    await Bun.sleep(20);
    expect([server.calls.length, transport.held]).toEqual([1, false]);
    answered.resolve();
    for (const answer of await Promise.all([first, third]))
      expect(decodeReply(answer, "Call", 1).struct(0)).toBeDefined();
    expect(server.calls).toHaveLength(2);
    transport.close();
  });

  test("bytes past the end of an answer end the connection", async () => {
    const message = wireMessage("Call", 1, []);
    const server = await started({ mode, answer: () => Buffer.concat([message, message]) });
    const transport = await opened(server.port, connection);
    // Behind a length the second message is part of the answer, which the codec refuses.
    const outcome = await failure(transport.call(CALL, time()).then((answer) => decodeReply(answer, "Call", 1)));
    expect(outcome).toBeInstanceOf(MalformedError);
    transport.close();
  });
});

test("bytes past the length of an answer end the connection", async () => {
  const port = await listening((socket) => {
    socket.once("data", () => {
      socket.write(saslAnswer(5));
      socket.once("data", () => {
        const message = wireMessage("Call", 1, []);
        const length = Buffer.alloc(4);
        length.writeUInt32BE(message.length);
        socket.write(Buffer.concat([length, message, Buffer.of(0)]));
      });
    });
  });
  const transport = await opened(port, LOGIN);
  expect(await failure(transport.call(CALL, time()))).toBeInstanceOf(MalformedError);
  expect(transport.closed).toBe(true);
});

describe("the bound of a message", () => {
  test("a stated length past 32 MiB is refused before the body comes", async () => {
    const port = await listening((socket) => {
      socket.once("data", () => {
        socket.write(saslAnswer(5));
        socket.once("data", () => {
          const length = Buffer.alloc(4);
          length.writeUInt32BE(MESSAGE_MAX_BYTES + 1);
          socket.write(length);
        });
      });
    });
    const transport = await opened(port, LOGIN);
    const error = await failure(transport.call(CALL, time()));
    expect([error.kind, error.message]).toEqual([
      "query",
      "One part of the result is larger than 32 MiB. Select fewer or narrower columns.",
    ]);
    expect(transport.closed).toBe(true);
  });

  test("bytes that arrive when nothing was asked end the connection", async () => {
    const port = await listening((socket) => {
      socket.once("data", () => socket.write(Buffer.concat([saslAnswer(5)])));
      setTimeout(() => socket.write("late"), 30);
    });
    const transport = await opened(port, LOGIN);
    while (!transport.closed) await Bun.sleep(1);
    expect(await failure(transport.call(CALL, time()))).toBeInstanceOf(ConnectionLostError);
  });
});
