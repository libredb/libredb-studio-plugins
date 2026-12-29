/**
 * The opening of a connection, step by step, against a server that checks the sign-in: a tenant's port, the schema, the
 * read-only setting, and what each refusal becomes.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { ConnectionInput } from "../../src/connection-options";
import {
  CLOSED_AT_START,
  ConnectionLostError,
  HanaError,
  MalformedError,
  NO_ANSWER,
  NO_COMMON_METHOD,
  PASSWORD_CHANGE_NEEDED,
  SERVER_UNPROVEN,
  SIGN_IN_FAILED,
  TLS_REQUIRED,
} from "../../src/errors";
import { LOGIN_MAX_BYTES, Session, statementRequest } from "../../src/session";
import { endpointAt, LOOPBACK_EGRESS, PASSWORD } from "../helpers/endpoint";
import { type HanaServer, type HanaServerOptions, type Reply, startHanaServer } from "../helpers/hana-server";
import {
  affected,
  errorPart,
  fieldList,
  flags,
  optionsOf,
  packetOf,
  type ReceivedRequest,
  table,
} from "../helpers/wire";

const servers: HanaServer[] = [];
const serve = async (options: HanaServerOptions = {}): Promise<HanaServer> => {
  const server = await startHanaServer(options);
  servers.push(server);
  return server;
};
afterEach(() => Promise.all(servers.splice(0).map((server) => server.stop())));

const signal = () => AbortSignal.timeout(5_000);

function open(
  port: number,
  connection: ConnectionInput["connection"] = {},
  { readOnly = false, ...rest }: Partial<ConnectionInput> & { readonly readOnly?: boolean } = {},
): Promise<Session> {
  return Session.open(endpointAt(port, connection, rest), LOOPBACK_EGRESS, signal(), readOnly);
}

async function refusal(opening: Promise<unknown>): Promise<HanaError> {
  const error = await opening.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (error instanceof HanaError) return error;
  throw new Error(`expected a refusal, got ${String(error)}`);
}

const failing = (code: number, message = "words of the server") => ({ error: { code, message } });
const on =
  (type: number, reply: Reply) =>
  (request: ReceivedRequest): Reply | undefined =>
    request.type === type ? reply : undefined;

describe("signing in", () => {
  test.each(["SCRAMSHA256", "SCRAMPBKDF2SHA256"] as const)(
    "works with %s and names the client, not the machine",
    async (method) => {
      const server = await serve({ method });
      const session = await open(server.port);
      expect(session.facts).toEqual({ version: "2.00.089.06.1", database: "HXE" });
      const sent = Buffer.concat(server.requests.flatMap(({ parts }) => parts.map(({ body }) => body))).toString(
        "latin1",
      );
      expect(sent).toContain("LibreDB Studio");
      expect(sent).toContain(" 1@libredb-studio");
      expect(sent).not.toContain(PASSWORD);
      await session.leave();
      await server.idle();
      expect(server.requests.map(({ type }) => type)).toEqual([65, 66, 77]);
    },
  );

  test("ends with the server's reason in the package's words, and leaves no socket", async () => {
    const cases: readonly (readonly [HanaServerOptions, string, string])[] = [
      [{ password: "another" }, "authentication", SIGN_IN_FAILED],
      [{ intercept: on(65, failing(1033)) }, "authentication", NO_COMMON_METHOD],
      [{ intercept: on(65, failing(4321)) }, "connection", TLS_REQUIRED],
      [{ intercept: on(66, failing(414)) }, "authentication", PASSWORD_CHANGE_NEEDED],
      [{ intercept: on(66, failing(9)) }, "connection", "The server opened no connection: words of the server"],
      [{ greeting: "close" }, "connection", CLOSED_AT_START],
      [{ intercept: on(65, "close") }, "connection", CLOSED_AT_START],
      [{ greeting: Buffer.alloc(9) }, "connection", new MalformedError().message],
      [{ connectOptions: { 23: 1 } }, "connection", new MalformedError().message],
      [{ intercept: on(65, Buffer.alloc(56, 0xff)) }, "connection", new MalformedError().message],
    ];
    for (const [options, kind, message] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- each server is its own.
      const server = await serve(options);
      // oxlint-disable-next-line no-await-in-loop -- each server is its own.
      expect(await refusal(open(server.port))).toMatchObject({ kind, message });
      // oxlint-disable-next-line no-await-in-loop -- each server is its own.
      await server.idle();
    }
  });

  test("refuses a server that does not prove that it knows the password", async () => {
    const server = await serve({
      intercept: on(66, [
        { kind: 33, count: 1, body: fieldList("SCRAMPBKDF2SHA256", fieldList(Buffer.alloc(32))) },
        optionsOf(42, { 23: 8 }),
      ]),
    });
    expect(await refusal(open(server.port))).toMatchObject({ kind: "authentication", message: SERVER_UNPROVEN });
  });

  test("waits 8 seconds for each answer, the first one of the connection too", async () => {
    const original = AbortSignal.timeout.bind(AbortSignal);
    const held: Record<string, HanaServerOptions> = {
      greeting: { greeting: "hold" },
      challenge: { intercept: on(65, "hold") },
      proof: { intercept: on(66, "hold") },
    };
    for (const [name, options] of Object.entries(held)) {
      // oxlint-disable-next-line no-await-in-loop -- each server is its own.
      const server = await serve(options);
      const caller = signal();
      const asked: number[] = [];
      const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        asked.push(ms);
        return original(ms === 8_000 ? 100 : ms);
      });
      const opening = refusal(Session.open(endpointAt(server.port), LOOPBACK_EGRESS, caller, false));
      // oxlint-disable-next-line no-await-in-loop -- each server is its own.
      const refused = await opening.finally(() => timeout.mockRestore());
      expect([name, refused.kind, refused.message]).toEqual([name, "connection", NO_ANSWER]);
      expect(new Set(asked)).toEqual(new Set([8_000]));
      // oxlint-disable-next-line no-await-in-loop -- each server is its own.
      await server.idle();
    }
  });

  test("that is stopped as the socket is there, before a byte is sent, leaves none", async () => {
    const server = await serve();
    const stop = new AbortController();
    const original = AbortSignal.timeout.bind(AbortSignal);
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      stop.abort();
      return original(ms);
    });
    const opening = refusal(Session.open(endpointAt(server.port), LOOPBACK_EGRESS, stop.signal, false));
    expect((await opening.finally(() => timeout.mockRestore())).kind).toBe("cancelled");
    await server.idle();
    expect(server.requests).toEqual([]);
  });

  test("keeps the password out of what the server says of itself", async () => {
    const server = await serve({ connectOptions: { 44: `2.00 ${PASSWORD}`, 45: `H ${PASSWORD}` } });
    const { version, database } = (await open(server.port)).facts;
    expect([version, database].map((said) => [said === "", said.includes(PASSWORD)])).toEqual([
      [false, false],
      [false, false],
    ]);
  });

  test("reads no answer past 64 KiB", async () => {
    const header = Buffer.alloc(32);
    header.writeUInt32LE(LOGIN_MAX_BYTES, 12);
    const server = await serve({ intercept: on(65, header) });
    expect(await refusal(open(server.port))).toBeInstanceOf(MalformedError);
  });
});

describe("the tenant of the Database field", () => {
  test("is reached on the port the server names, on the same host, without asking again", async () => {
    const tenant = await serve();
    // Option 2 is the server's own address, which is neither dialled nor shown.
    const system = await serve({ intercept: on(82, [optionsOf(67, { 2: "10.1.2.3", 3: tenant.port })]) });
    const session = await open(system.port, { database: "hxe" });
    expect([system.connections.made, tenant.connections.made]).toEqual([1, 1]);
    expect(system.requests.map(({ type }) => type)).toEqual([82]);
    expect(tenant.requests.map(({ type }) => type)).toEqual([65, 66]);
    await system.idle();
    await session.leave();
  });

  test("is this connection's where the server says so", async () => {
    const server = await serve({ intercept: on(82, [optionsOf(67, { 4: true })]) });
    await (await open(server.port, { database: "HXE" })).leave();
    expect(server.connections.made).toBe(1);
  });

  test("is refused where it is missing, another one, behind a tunnel, or on a port that is none", async () => {
    const asked = async (reply: Reply, rest: Partial<ConnectionInput> = {}, options: HanaServerOptions = {}) => {
      const server = await serve({ ...options, intercept: on(82, reply) });
      const { kind, message } = await refusal(open(server.port, { database: "T1" }, rest));
      await server.idle();
      return [kind, message];
    };
    const here = [optionsOf(67, { 4: true })];
    expect(await asked(failing(2))).toEqual(["config", "Database T1 does not exist on this server, or it is stopped."]);
    expect(await asked(here)).toEqual(["config", "The server connected to database HXE, not to T1."]);
    expect(await asked([optionsOf(67, { 3: 39_041 })], { tunnelFarEnd: { host: "db.example", port: 39_017 } })).toEqual(
      [
        "config",
        "Database T1 is on port 39041 of this server, which the SSH tunnel does not reach. Set Port to 39041 and leave Database empty.",
      ],
    );
    for (const port of [0, 65_536, -1]) {
      // oxlint-disable-next-line no-await-in-loop -- each port is its own server.
      expect(await asked([optionsOf(67, { 3: port })])).toEqual(["connection", new MalformedError().message]);
    }
  });
});

describe("what a connection starts with", () => {
  test("is the schema, its name quoted, and then the server's read-only setting", async () => {
    const server = await serve();
    const session = await open(server.port, { schema: 'a"b' }, { readOnly: true });
    expect(server.requests.map(({ text }) => text).filter((text) => text !== "")).toEqual([
      'SET SCHEMA "a""b"',
      "SET TRANSACTION READ ONLY",
    ]);
    await session.leave();
  });

  test("a schema the server does not know, and a password to change first, are told", async () => {
    const answering = (code: number) =>
      serve({ intercept: ({ text }) => (text.startsWith("SET SCHEMA") ? failing(code) : undefined) });
    expect(await refusal(open((await answering(362)).port, { schema: "NOPE" }))).toMatchObject({
      kind: "config",
      message: "Schema NOPE does not exist on this server, or this user may not see it.",
    });
    expect(await refusal(open((await answering(414)).port, { schema: "NOPE" }))).toMatchObject({
      kind: "authentication",
      message: PASSWORD_CHANGE_NEEDED,
    });
  });

  test("a server that does not say it is read-only now has its connection closed", async () => {
    for (const answer of [[], [flags({ 1: true })], [flags({ 7: false })]]) {
      // oxlint-disable-next-line no-await-in-loop -- each server is its own.
      const server = await serve({ intercept: ({ text }) => (text.includes("READ ONLY") ? answer : undefined) });
      // oxlint-disable-next-line no-await-in-loop -- each server is its own.
      const { message } = await refusal(open(server.port, {}, { readOnly: true }));
      expect(message).toBe("The server did not make this connection read-only, so it was closed.");
      // oxlint-disable-next-line no-await-in-loop -- each server is its own.
      await server.idle();
    }
  });
});

describe("an answer on an open connection", () => {
  const asking = async (reply: Reply, readOnly = false) => {
    const server = await serve({ answer: () => reply });
    const session = await open(server.port, {}, { readOnly });
    const answer = await session
      .ask(statementRequest("SELECT 1 FROM DUMMY"), signal(), { commits: true, statement: "SELECT 1 FROM DUMMY" })
      .catch((error: unknown) => error);
    return { session, answer };
  };

  test("that ends the read-only mode closes the connection, and one that does not speak of it is read", async () => {
    const ended = await asking([flags({ 7: false })], true);
    expect(ended.answer).toMatchObject({
      message: "The server ended this connection's read-only mode, so it was closed.",
    });
    expect(ended.session.usable).toBe(false);
    const read = await asking(table([[1]]), true);
    expect(read.session.usable).toBe(true);
    // A connection that may write is told so by the server as a matter of course.
    expect((await asking([flags({ 7: false })])).session.usable).toBe(true);
  });

  test("that succeeded with an error part is a warning", async () => {
    const words = `careful ${PASSWORD}`;
    const { answer } = await asking([affected(1), errorPart({ code: 1347, message: "careful", level: 0 })]);
    expect(answer).toMatchObject({ warnings: [{ message: "careful", code: 1347 }] });
    const secret = await asking([errorPart({ code: 1347, message: words, level: 0 })]);
    expect(JSON.stringify((secret.answer as { warnings: unknown }).warnings)).not.toContain(PASSWORD);
  });

  test("that is no packet, or that nobody asked for, closes the connection", async () => {
    const twoSegments = packetOf({ parts: [affected(1)] });
    twoSegments.writeInt16LE(2, 20);
    const broken = await asking(twoSegments);
    expect(broken.answer).toBeInstanceOf(MalformedError);
    expect(broken.session.usable).toBe(false);
    const { session } = await asking(table([[1]]));
    expect(session.usable).toBe(true);
    servers.at(-1)?.push(packetOf({ parts: [affected(1)] }));
    // oxlint-disable-next-line no-await-in-loop -- each turn looks again.
    while (session.usable) await Bun.sleep(1);
    expect(await session.ask(statementRequest("X"), signal()).catch((error: unknown) => error)).toBeInstanceOf(
      ConnectionLostError,
    );
  });

  test("that failed without an error part closes the connection", async () => {
    const { session, answer } = await asking({ failed: true, parts: [] });
    expect(answer).toBeInstanceOf(MalformedError);
    expect(session.usable).toBe(false);
  });
});

describe("a connection", () => {
  test("sends a request once the one before it is answered, though the one between them was stopped", async () => {
    const answered = Promise.withResolvers<void>();
    const server = await serve({
      answer: async ({ text }) => {
        if (text === "FIRST") await answered.promise;
        return table([[1]]);
      },
    });
    const caller = signal();
    const session = await Session.open(endpointAt(server.port), LOOPBACK_EGRESS, caller, false);
    const stop = new AbortController();
    const first = session.ask(statementRequest("FIRST"), caller);
    const stopped = refusal(session.ask(statementRequest("STOPPED"), stop.signal));
    const third = session.ask(statementRequest("THIRD"), caller);
    stop.abort();
    expect((await stopped).kind).toBe("cancelled");
    await Bun.sleep(20);
    expect(server.statements()).toEqual(["FIRST"]);
    answered.resolve();
    await Promise.all([first, third]);
    expect(server.statements()).toEqual(["FIRST", "THIRD"]);
    session.close();
  });

  test("leaves at once under a request that is out, and waits 2 seconds at the most for its goodbye", async () => {
    const held = async (statement: string | undefined) => {
      const server = await serve({
        intercept: ({ type, text }) => (type === 77 || text === "SLOW" ? "hold" : undefined),
      });
      const session = await Session.open(endpointAt(server.port), LOOPBACK_EGRESS, signal(), false);
      const running = statement === undefined ? undefined : refusal(session.ask(statementRequest(statement), signal()));
      await Bun.sleep(20);
      const started = performance.now();
      await session.leave();
      const time = performance.now() - started;
      await running;
      return time;
    };
    const [busy, idle] = await Promise.all([held("SLOW"), held(undefined)]);
    expect(busy).toBeLessThan(1_000);
    expect(idle).toBeGreaterThan(1_900);
    expect(idle).toBeLessThan(3_500);
  });
});

test("an opening that is stopped at any step leaves no socket behind", async () => {
  const steps: Record<string, (request: ReceivedRequest) => boolean> = {
    tenant: ({ type }) => type === 82,
    challenge: ({ type }) => type === 65,
    proof: ({ type }) => type === 66,
    schema: ({ text }) => text.startsWith("SET SCHEMA"),
    "read-only": ({ text }) => text.includes("READ ONLY"),
  };
  const outcome = async (options: HanaServerOptions, reached: Promise<void>) => {
    const server = await serve(options);
    const stop = new AbortController();
    const endpoint = endpointAt(server.port, { database: "HXE", schema: "S" });
    const opening = refusal(Session.open(endpoint, LOOPBACK_EGRESS, stop.signal, true));
    await reached;
    stop.abort();
    const { kind } = await opening;
    await server.idle();
    return [kind, server.connections.open];
  };
  expect(await outcome({ greeting: "hold" }, Bun.sleep(50))).toEqual(["cancelled", 0]);
  for (const [name, holds] of Object.entries(steps)) {
    const reached = Promise.withResolvers<void>();
    const intercept = (request: ReceivedRequest): Reply | undefined => {
      if (holds(request)) {
        reached.resolve();
        return "hold";
      }
      return request.type === 82 ? [optionsOf(67, { 4: true })] : undefined;
    };
    // oxlint-disable-next-line no-await-in-loop -- each step is its own opening.
    expect([name, await outcome({ intercept }, reached.promise)]).toEqual([name, ["cancelled", 0]]);
  }
});
