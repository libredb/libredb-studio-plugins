/** One session: its sign-in, its answers, and every message that is not the answer to what was asked. */
import { afterEach, describe, expect, test } from "bun:test";
import type { TdengineError } from "../../src/errors";
import { readConnectionOptions } from "../../src/connection-options";
import { openSession, type Session } from "../../src/session";
import { blockAnswer, encodeBlock, serverFrame } from "../helpers/blocks";
import { captured, headOf, VERSIONS, replayed } from "../helpers/captures";
import { PASSWORD, SIGN_IN } from "../helpers/credentials";
import { loopbackEgress } from "../helpers/egress";
import { type FakeOptions, type FakeTdengine, fakeTdengine } from "../helpers/fake-tdengine";

const servers: FakeTdengine[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function connect(options: FakeOptions, fields = {}, signal = AbortSignal.timeout(5_000)): Promise<Session> {
  const server = await fakeTdengine(options);
  servers.push(server);
  const connection = { host: "127.0.0.1", port: server.port, ...SIGN_IN, ...fields };
  return openSession(readConnectionOptions({ connection }), loopbackEgress(), signal);
}

const failureOf = async (work: Promise<unknown>): Promise<TdengineError> => {
  const error = await work.then(
    () => new Error("nothing failed"),
    (reason: unknown) => reason,
  );
  return error as TdengineError;
};

async function refusedWith(options: FakeOptions, fields = {}) {
  const { kind, message, code } = await failureOf(connect(options, fields));
  return { kind, message, code };
}

describe("a sign-in", () => {
  test.each([
    [
      { code: 855, message: "Authentication failure" },
      "authentication",
      "The server refused the user name or the password.",
    ],
    [{ code: 849, message: "Invalid user" }, "authentication", "The server refused the user name or the password."],
    [{ code: 904, message: "Database not exist" }, "config", "The database power does not exist."],
    [{ code: 9750, message: "Database not specified" }, "config", "The database power does not exist."],
    [
      { code: 9906, message: "Invalid timezone" },
      "config",
      "The server does not know the time zone UTC. Take its full name in the tz database, such as Europe/Rome.",
    ],
    [{ code: 11, message: "Unable to establish connection" }, "connection", "Unable to establish connection (code 11)"],
  ])("that ends with %p", async (failure, kind, message) => {
    const told = await refusedWith({ signIn: () => failure }, { database: "power" });
    expect(told).toMatchObject({ kind, message });
  });

  test("whose words hold the password shows none of them", async () => {
    const { message } = await refusedWith({ signIn: () => ({ code: 1, message: `no ${PASSWORD} here` }) });
    expect(message).toBe("(the server's text was withheld because it contained the configured credential) (code 1)");
  });

  test.each([
    ["HTTP/1.1 404 Not Found\r\n\r\n", "The answer is not one of TDengine. Check Host and Port."],
    ["HTTP/1.1 308 X\r\nLocation: https://db.example/\r\n\r\n", "The server answered with a redirect"],
  ])("a server that takes no upgrade never sees the password", async (upgrade, message) => {
    const error = await failureOf(connect({ upgrade }));
    expect(error.kind).toBe("connection");
    expect(error.message).toStartWith(message);
    expect(servers[0]!.sessions).toEqual([]);
  });

  test("is ended by a signal, before it and while it is waited for", async () => {
    expect(await failureOf(connect({}, {}, AbortSignal.abort()))).toMatchObject({ kind: "cancelled" });
    const silences: readonly FakeOptions[] = [{ upgrade: "silent" }, { signIn: () => "silent" }];
    for (const silent of silences) {
      const signal = AbortSignal.timeout(50);
      expect(await failureOf(connect(silent, {}, signal))).toMatchObject({ kind: "timeout" });
      await Bun.sleep(10);
      expect(servers.at(-1)!.open()).toBe(0);
    }
  });

  test("a server that says nothing is given up after eight seconds", async () => {
    const error = await failureOf(connect({ signIn: () => "silent" }, {}, AbortSignal.timeout(20_000)));
    expect(error).toMatchObject({
      kind: "connection",
      message: "The server did not answer in time. Check Host and Port.",
    });
  }, 15_000);
});

describe("a statement", () => {
  test("of 10,000 columns is read, and one more is a broken answer", async () => {
    for (const [count, message] of [
      [10_000, "nothing failed"],
      [10_001, "TDengine sent a message this package cannot read."],
    ] as const) {
      const columns = Array.from({ length: count }, (_, at) => ({ name: `c${at}`, type: 4 }));
      const session = await connect({ answer: () => ({ columns, blocks: [] }) });
      expect((await failureOf(session.statement("wide"))).message).toBe(message);
      session.end({ kind: "connection", message: "over" } as TdengineError);
    }
  });

  test("answers its rows, the rows it changed, or its refusal, and the session goes on", async () => {
    const session = await connect({
      answer: (sql) => {
        if (sql === "write") return { affected: 3 };
        if (sql === "wrong") return { code: 9728, message: "syntax error" };
        return sql === "read" ? { columns: [{ name: "n", type: 4 }], blocks: [[[7]]] } : undefined;
      },
    });
    expect(session.version).toBe("3.4.4.2.community");
    expect(await session.statement("write")).toEqual({ affected: 3 });
    expect(await failureOf(session.statement("wrong"))).toMatchObject({ kind: "query", code: 9728 });
    const answer = await session.statement("read");
    if (!("head" in answer)) throw new Error("expected rows");
    expect(answer.head.columns).toEqual([{ name: "n", type: 4, precision: 0, scale: 0 }]);
    expect(await session.block(answer.head)).toEqual(encodeBlock([{ name: "n", type: 4 }], [[7]]));
    expect(await session.block(answer.head)).toBeUndefined();
    session.end({ kind: "connection", message: "over" } as TdengineError);
    expect(await failureOf(session.statement("read"))).toMatchObject({ message: "over" });
  });

  test.each(VERSIONS)("a time has the precision TDengine %s states for the whole result", async (version) => {
    const sql = "select * from nano.types order by ts";
    const { head } = captured(version, sql);
    const session = await connect({ answer: (asked) => replayed(version, asked) });
    const answer = await session.statement(sql);
    if (!("head" in answer)) throw new Error("expected rows");
    expect(answer.head.columns).toEqual([...headOf({ sql, head, blocks: [] })]);
    expect(answer.head.columns.filter(({ type }) => type === 9).map(({ precision }) => precision)).toEqual([2, 2]);
  });

  const HEAD = {
    id: 1,
    is_update: false,
    fields_count: 1,
    fields_names: ["n"],
    fields_types: [4],
    fields_precisions: [0],
    fields_scales: [0],
    precision: 0,
  };
  test.each<readonly [string, Readonly<Record<string, unknown>>]>([
    ["is of another request", { ...HEAD, req_id: 999 }],
    ["is of another action", { ...HEAD, action: "fetch" }],
    ["has no code", { ...HEAD, code: "0" }],
    ["has no number", { ...HEAD, id: -1 }],
    [
      "has no columns",
      { ...HEAD, fields_count: 0, fields_names: [], fields_types: [], fields_precisions: [], fields_scales: [] },
    ],
    ["counts other columns than it names", { ...HEAD, fields_count: 2 }],
    ["counts more columns than any table has", { ...HEAD, fields_count: 10_001 }],
    ["names a column by a number", { ...HEAD, fields_names: [5] }],
    ["has a type that is no number", { ...HEAD, fields_types: ["INT"] }],
    ["states no precision", { ...HEAD, precision: null }],
  ])("an answer that %s ends the session", async (_, answer) => {
    const session = await connect({
      answer: (sql, { send }) => {
        if (sql !== "odd") return undefined;
        send({ action: "query", req_id: 5, ...answer });
        return "silent";
      },
    });
    for (let more = 0; more < 2; more += 1) {
      expect(await failureOf(session.statement("odd", 5))).toMatchObject({
        kind: "connection",
        message: "TDengine sent a message this package cannot read.",
      });
    }
    expect(servers[0]!.statements()).toEqual(["odd"]);
  });

  test.each(["[]", "null", "{", '"a"'])("an answer that is %s ends the session", async (text) => {
    const session = await connect({
      answer: (_, { socket }) => {
        socket.write(serverFrame(0x81, text));
        return "silent";
      },
    });
    expect(await failureOf(session.statement("odd"))).toMatchObject({ kind: "connection" });
  });

  test("bytes in the place of a text end it, and a text in the place of bytes", async () => {
    const bytes = await connect({
      answer: (_, { socket }) => {
        socket.write(serverFrame(0x82, "{}"));
        return "silent";
      },
    });
    expect(await failureOf(bytes.statement("odd"))).toMatchObject({ kind: "connection" });
    const text = await connect({
      answer: (_, session) => ({
        columns: [{ name: "n", type: 4 }],
        blocks: (function* () {
          session.socket.write(serverFrame(0x81, "{}"));
          yield "silent" as const;
        })(),
      }),
    });
    const answer = await text.statement("read");
    if (!("head" in answer)) throw new Error("expected rows");
    expect(await failureOf(text.block(answer.head))).toMatchObject({ kind: "connection" });
  });
});

describe("a block", () => {
  const block = encodeBlock([{ name: "n", type: 4 }], [[7]]);

  /** What a session reads where the answer to its first block request is `change` of the right one. */
  async function answered(change: (request: bigint) => Buffer): Promise<unknown> {
    const session = await connect({
      answer: (_, { socket }) => ({
        columns: [{ name: "n", type: 4 }],
        blocks: (function* () {
          // The sign-in and the statement were the first two.
          socket.write(serverFrame(0x82, change(BigInt(3))));
          yield "silent" as const;
        })(),
      }),
    });
    const answer = await session.statement("read");
    if (!("head" in answer)) throw new Error("expected rows");
    return session.block(answer.head).catch((error: unknown) => error);
  }

  const edited = (edit: (bytes: Buffer) => void) => (request: bigint) => {
    const bytes = blockAnswer(request, BigInt(1), { block });
    edit(bytes);
    return bytes;
  };

  test("is answered as its bytes", async () => {
    expect(await answered(edited(() => {}))).toEqual(block);
  });

  test.each<readonly [string, (request: bigint) => Buffer]>([
    ["is shorter than its head", () => Buffer.alloc(41)],
    ["answers another action", edited((bytes) => bytes.writeBigUInt64LE(BigInt(8), 8))],
    ["answers another request", edited((bytes) => bytes.writeBigUInt64LE(BigInt(99), 26))],
    ["states a longer text than it has", edited((bytes) => bytes.writeUInt32LE(0xffffffff, 38))],
    ["is of another result", edited((bytes) => bytes.writeBigUInt64LE(BigInt(2), 42))],
    ["states a longer block than it has", edited((bytes) => bytes.writeUInt32LE(0xffffffff, 51))],
    ["states a shorter block than it has", edited((bytes) => bytes.writeUInt32LE(3, 51))],
    ["ends before its block", (request) => blockAnswer(request, BigInt(1), { block }).subarray(0, 53)],
  ])("that %s ends the session", async (_, change) => {
    expect(await answered(change)).toMatchObject({
      kind: "connection",
      message: "TDengine sent a message this package cannot read.",
    });
  });

  test("that is a failure says that rows are missing, with its code", async () => {
    // The bits above the number say where in the server it arose.
    const code = 0x80000000 + 1_312;
    const failure = { code, message: "Out of memory" };
    expect(await answered((request) => blockAnswer(request, BigInt(1), failure))).toMatchObject({
      kind: "connection",
      code: 1_312,
      message:
        "The server could not read the result to its end, so the rows shown are not all: Out of memory (code 1312)",
    });
  });
});
