/**
 * A session against a server in the test's process: what the sign-in holds, how each of its failures is told, what a
 * message that is not the answer does, and how a session leaves.
 */
import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { readConnectionOptions } from "../../src/connection-options";
import { connectionError, type IotdbError } from "../../src/errors";
import { openSession, TIME_PLACE } from "../../src/session";
import { PASSWORD, SIGN_IN, USER } from "../helpers/credentials";
import { loopbackEgress } from "../helpers/egress";
import { type FakeIotdb, type FakeOptions, fakeIotdb } from "../helpers/fake-iotdb";
import { exception, type Fields, framed, reply } from "../helpers/wire";

const servers: FakeIotdb[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

interface Signing {
  readonly engine?: string;
  readonly timezone?: string;
  readonly database?: string;
  readonly signal?: AbortSignal;
}

async function open(options: FakeOptions = {}, { engine = "iotdb", timezone, database, signal }: Signing = {}) {
  const server = await fakeIotdb(options);
  servers.push(server);
  const connection = {
    host: "127.0.0.1",
    port: server.port,
    ...SIGN_IN,
    ...(database === undefined ? {} : { database }),
  };
  const read = readConnectionOptions({ engine, connection, ...(timezone === undefined ? {} : { timezone }) });
  return { server, opening: openSession(read, loopbackEgress(), signal ?? AbortSignal.timeout(5_000)) };
}

async function failure(options: FakeOptions, signing?: Signing): Promise<IotdbError> {
  const { opening } = await open(options, signing);
  return opening.then(
    () => {
      throw new Error("the session opened");
    },
    (error: IotdbError) => error,
  );
}

const ASKED = { fetchSize: 10, timeoutMs: 1_000 };
const until = async (holds: () => boolean): Promise<void> => {
  while (!holds()) await Bun.sleep(1);
};

describe("the sign-in", () => {
  test("that is never answered ends in 8 s, and one that was answered leaves no timer", async () => {
    jest.useFakeTimers();
    try {
      const { opening: answered } = await open({}, { signal: new AbortController().signal });
      const session = await answered;
      expect(jest.getTimerCount()).toBe(0);
      session.end(connectionError("over"));
      const { server, opening } = await open({ signIn: () => "silent" }, { signal: new AbortController().signal });
      const failed = opening.catch((error: IotdbError) => error.message);
      while (server.sessions.length === 0) await new Promise((resolve) => setImmediate(resolve));
      jest.advanceTimersByTime(8_000);
      expect(await failed).toBe("The server did not answer in time. Check Host and Port.");
    } finally {
      jest.useRealTimers();
    }
  });

  test("states the user, the zone and the model, and the database of the table model alone", async () => {
    const signedIn = async (signing: Signing) => {
      const { server, opening } = await open({}, signing);
      (await opening).end(connectionError("over"));
      const { 2: zone, 3: user, 4: password, 5: configuration } = server.sessions[0]!.signIn;
      const more = [...(configuration as ReadonlyMap<string, Buffer>)].map(([key, value]) => [key, String(value)]);
      return [String(zone), String(user), String(password), Object.fromEntries(more)];
    };
    expect(await signedIn({ timezone: "Asia/Kolkata", database: "root.ln" })).toEqual([
      "Asia/Kolkata",
      USER,
      PASSWORD,
      { version: "V_1_0", sql_dialect: "tree" },
    ]);
    expect(await signedIn({ engine: "iotdbtable", database: "Plant" })).toEqual([
      "UTC",
      USER,
      PASSWORD,
      { version: "V_1_0", sql_dialect: "table", db: "Plant" },
    ]);
  });

  test.each([
    [
      { code: 801, message: "Authentication failed." },
      "authentication",
      "The server refused the user name or the password.",
    ],
    [{ code: 800, message: "x" }, "authentication", "The server refused the user name or the password."],
    [{ code: 804, message: "x" }, "authentication", "The server refused the user name or the password."],
    [{ code: 822, message: "x" }, "authentication", "The server has locked this user after failed sign-ins."],
    [{ code: 205, message: "x" }, "config", "This server is an older IoTDB, which has no table model."],
    [{ code: 999, message: `no session for ${PASSWORD}` }, "connection", "withheld"],
  ] as const)("refused with %p says what to change, without the password", async (refused, kind, words) => {
    const told = await failure({ signIn: () => refused });
    expect(told).toMatchObject({ kind });
    expect(told.message).toContain(words);
    expect(told.message).not.toContain(PASSWORD);
  });

  test.each([
    ["an HTTP service", Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n")],
    ["another Thrift service", framed(exception("openSession", 1, "Invalid method name: 'openSession'", 1))],
    ["an answer without a status", framed(reply("openSession", 1, { 0: { struct: {} } }))],
    ["an answer that is cut", framed(Buffer.from([0x80, 1, 0, 2, 0, 0]))],
  ])("answered by %s is told as no IoTDB", async (_, raw) => {
    expect(await failure({ signIn: () => ({ raw }) })).toMatchObject({
      kind: "connection",
      message: "The answer is not one of IoTDB. Check Host and Port.",
    });
  });

  test("that fails inside the server names the zone, unless it is the one every server knows", async () => {
    const raw = framed(exception("openSession", 1, "Internal error processing openSession", 6));
    const told = await failure({ signIn: () => ({ raw }) }, { timezone: "Asia/Qostanay" });
    expect(told).toMatchObject({ kind: "config" });
    expect(told.message).toStartWith("The server opened no session in the time zone Asia/Qostanay.");
    expect((await failure({ signIn: () => ({ raw }) })).message).toContain("not one of IoTDB");
  });

  test("closed without an answer, or stopped, says so", async () => {
    expect((await failure({ signIn: () => "broken" })).message).toStartWith("The server closed the connection before");
    const signal = AbortSignal.timeout(30);
    expect(await failure({ signIn: () => "silent" }, { signal })).toMatchObject({ kind: "timeout" });
    expect(await failure({}, { signal: AbortSignal.abort() })).toMatchObject({ kind: "cancelled" });
    await until(() => servers.every((server) => server.open() === 0));
  });

  test("is not sent where the call is over as the socket opens", async () => {
    const controller = new AbortController();
    const { signal } = controller;
    // The socket stands and the session has not begun: the listener of the dial is taken off between the two.
    const removed = spyOn(signal, "removeEventListener").mockImplementationOnce(() => controller.abort());
    const { server, opening } = await open({}, { signal });
    expect(await opening.catch((error: unknown) => error)).toMatchObject({ kind: "cancelled" });
    expect(removed).toHaveBeenCalled();
    await until(() => server.open() === 0);
    expect(server.sessions).toEqual([]);
  });

  test("states the unit of the server's times, or that it states none", async () => {
    const units = ["ms", "us", "ns", null].map(async (precision) => {
      const session = await (await open({ precision })).opening;
      session.end(connectionError("over"));
      return session.precision;
    });
    expect(await Promise.all(units)).toEqual(["ms", "us", "ns", undefined]);
    expect((await failure({ precision: "ps" })).message).toContain("a unit of its times this package does not know");
  });
});

test("a server that wants TLS and is spoken to in the clear is told as one, by the alert it answers", async () => {
  const signIn = () => ({ raw: Buffer.from("1503030002020a", "hex") });
  expect((await failure({ signIn })).message).toBe(
    "The server speaks TLS on this port. Choose a TLS mode under SSL / TLS.",
  );
});

/** A session whose one statement is answered with `fields`. */
async function answered(fields: Fields) {
  const { opening } = await open({
    answer: () => ({ replies: [reply("executeStatementV2", 0, { 0: { struct: fields } })] }),
  });
  return (await opening).statement("select 1", ASKED);
}
const OK = { 1: { struct: { 1: { i32: 200 } } }, 2: { i64: 5 } } as const;

describe("the columns of a result", () => {
  const heads = { 3: { strings: ["a", "b"] }, 6: { strings: ["INT32", "TEXT"] }, 14: { bool: false } } as const;
  const placesOf = async (fields: Fields) => {
    const answer = await answered({ ...OK, ...heads, ...fields });
    return "head" in answer ? answer.head.columns.map(({ name, place }) => [name, place]) : answer;
  };

  test("come with a word on whether more of them follow, and are refused without it", async () => {
    await expect(answered({ ...OK, ...heads, 14: undefined })).rejects.toThrow(
      "The server sent a message this package cannot read.",
    );
  });

  test("lie where a list says, or a map by their names, or in their order", async () => {
    expect(await placesOf({ 17: { numbers: [1, 0] } })).toEqual([
      ["a", 1],
      ["b", 0],
    ]);
    expect(await placesOf({ 9: { map: { b: 0, a: 1 } } })).toEqual([
      ["a", 1],
      ["b", 0],
    ]);
    expect(await placesOf({})).toEqual([
      ["a", 0],
      ["b", 1],
    ]);
  });

  test("begin with the time of the rows, unless the answer has none or names its place", async () => {
    expect(await placesOf({ 5: { bool: false } })).toEqual([
      ["Time", TIME_PLACE],
      ["a", 0],
      ["b", 1],
    ]);
    expect(await placesOf({ 5: { bool: true } })).toEqual([
      ["a", 0],
      ["b", 1],
    ]);
    expect(await placesOf({ 5: { bool: false }, 17: { numbers: [-1, 0] } })).toEqual([
      ["a", -1],
      ["b", 0],
    ]);
  });

  test("that do not fit each other are refused", async () => {
    const many = Array<string>(10_001).fill("a");
    for (const fields of [
      { 6: { strings: ["INT32"] } },
      { 6: undefined },
      { 17: { numbers: [0] } },
      { 9: { map: { a: 0 } } },
      { 3: { strings: many }, 6: { strings: many } },
    ] satisfies Fields[]) {
      await expect(placesOf(fields)).rejects.toThrow("The server sent a message this package cannot read.");
    }
  });

  test("are none where a statement was carried out", async () => {
    // A server may number such an answer too, and state no columns or an empty list of them.
    expect(await answered(OK)).toEqual({ done: true });
    expect(await answered({ ...OK, 3: { strings: [] }, 6: { strings: [] } })).toEqual({ done: true });
    expect(await answered({ 1: OK[1] })).toEqual({ done: true });
    expect(await answered({ 1: { struct: { 1: { i32: 400 } } } })).toEqual({ done: true });
  });
});

test("a part of more blocks than the package reads is refused, and one of as many is not", async () => {
  const blocks = (count: number) =>
    answered({
      ...OK,
      3: { strings: ["a"] },
      6: { strings: ["INT32"] },
      13: { strings: Array<string>(count).fill("") },
      14: { bool: false },
    });
  expect(await blocks(10_000)).toHaveProperty("head");
  await expect(blocks(10_001)).rejects.toThrow("The server sent a message this package cannot read.");
});

describe("a session", () => {
  test("goes on after a refusal of the server's, and ends with a message it cannot place", async () => {
    const replies = [reply("somethingElse", 0, {})];
    const { opening } = await open({
      answer: (sql) =>
        sql === "bad" ? { code: 701, message: "no such series" } : sql === "odd" ? { replies } : "done",
    });
    const session = await opening;
    await expect(session.statement("bad", ASKED)).rejects.toThrow("no such series (code 701)");
    expect(await session.statement("good", ASKED)).toEqual({ done: true });
    await expect(session.statement("odd", ASKED)).rejects.toThrow("cannot read");
    await expect(session.statement("good", ASKED)).rejects.toThrow("cannot read");
    await until(() => servers[0]!.open() === 0);
  });

  test("tells the server of its end, and of a result nobody reads on", async () => {
    const { server, opening } = await open({
      answer: () => ({ columns: [{ name: "a", type: "INT32" }], parts: [[[[1]]], [[[2]]]] }),
    });
    const session = await opening;
    const answer = await session.statement("select a", ASKED);
    session.end(connectionError("over"), "head" in answer ? answer.head : undefined);
    await until(() => server.open() === 0);
    expect(server.sessions[0]!.calls.slice(-2)).toEqual(["closeOperation", "closeSession"]);
    await expect(session.statement("select a", ASKED)).rejects.toThrow("over");
  });

  test("ends its socket at once where a statement is out", async () => {
    const { server, opening } = await open({ answer: () => "silent" });
    const session = await opening;
    const waiting = session.statement("select a", ASKED).catch((error: Error) => error.message);
    await until(() => server.statements().length === 1);
    session.end(connectionError("over"));
    expect(await waiting).toBe("over");
    await until(() => server.open() === 0);
    expect(server.sessions[0]!.calls.at(-1)).toBe("executeStatementV2");
  });
});
