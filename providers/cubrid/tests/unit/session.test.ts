/** The opening of a connection, step by step, and what each request on it becomes, against a broker in the test. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { charsetOf } from "../../src/charset";
import type { ConnectionInput } from "../../src/connection-options";
import {
  CLOSED_WHILE_OPENING,
  ConnectionLostError,
  CubridError,
  MalformedError,
  NO_ANSWER,
  NOT_A_BROKER,
  OLDER_PROTOCOL,
  OTHER_SETTINGS,
} from "../../src/errors";
import { Session, SIGN_IN_MAX_BYTES } from "../../src/session";
import { type Broker, type BrokerOptions, startBroker } from "../helpers/broker";
import { endpointAt, LOOPBACK_EGRESS, PASSWORD } from "../helpers/endpoint";
import { CHARSET, errorOf, int, TYPE } from "../helpers/wire";

const brokers: Broker[] = [];
const serve = async (options: BrokerOptions = {}): Promise<Broker> => {
  const broker = await startBroker(options);
  brokers.push(broker);
  return broker;
};
afterEach(() => Promise.all(brokers.splice(0).map((broker) => broker.stop())));

const signal = () => AbortSignal.timeout(5_000);
const open = (
  port: number,
  connection: ConnectionInput["connection"] = {},
  rest: Partial<ConnectionInput> = {},
): Promise<Session> => Session.open(endpointAt(port, connection, rest), LOOPBACK_EGRESS, signal());

async function refusal(work: Promise<unknown>): Promise<CubridError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (error instanceof CubridError) return error;
  throw new Error(`expected a refusal, got ${String(error)}`);
}

const sql = (text: string): Buffer => Buffer.from(text);
const asking = { signal: new AbortController().signal };
const executing = { ...asking, commits: true, fetches: true };
const failing = (code: number, message = "words of the server") => errorOf({ code, message });

describe("signing in", () => {
  test("sends the three names, tells what the server says of itself, and ends the opening's transaction", async () => {
    const broker = await serve({ intercept: () => undefined });
    const session = await open(broker.port);
    expect(session.facts).toEqual({ version: "11.4.7.1995.1a2b3c4", charset: "utf8", user: "ALICE" });
    expect(broker.signIns).toEqual([["demodb", "alice", PASSWORD]]);
    expect(broker.greetings).toEqual(["CUBRK"]);
    await session.leave();
    await broker.idle();
    expect(broker.functions()).toEqual([31]);
  });

  test("ends with the server's reason in the package's words, and leaves no socket", async () => {
    const cases: readonly (readonly [BrokerOptions, string, string])[] = [
      [{ password: "another" }, "authentication", "The password is wrong or missing."],
      [{ signIn: failing(-165) }, "authentication", "This user does not exist in the database."],
      [
        { signIn: failing(-677, "Failed to connect to 'x' on the following host(s): db-1") },
        "config",
        "Database demodb does not exist on this server, or it is not started. Letter case matters.",
      ],
      [{ signIn: failing(-10_018) }, "connection", "The broker's access list does not allow this address."],
      [{ signIn: failing(-9) }, "connection", "The server opened no connection: words of the server"],
      [{ signIn: "close" }, "connection", CLOSED_WHILE_OPENING],
      [{ signIn: int(5) }, "connection", new MalformedError().message],
      [{ protocol: 6 }, "connection", OLDER_PROTOCOL],
      [{ facts: { backslashes: 1 } }, "config", OTHER_SETTINGS],
      [{ facts: { quotes: "v" } }, "config", OTHER_SETTINGS],
      [{ greeting: "close" }, "connection", CLOSED_WHILE_OPENING],
      [{ greeting: Buffer.from("HTTP/1.1 400 Bad Request") }, "connection", NOT_A_BROKER],
      [{ greeting: Buffer.from("HTTP") }, "connection", NOT_A_BROKER],
      [{ greeting: -1_018 }, "connection", NOT_A_BROKER],
      [{ greeting: -10_017 }, "connection", "The broker has no free process (MAX_NUM_APPL_SERVER). Try again later."],
      [
        { greeting: -10_103 },
        "connection",
        "This broker takes only TLS connections. Choose an SSL mode under SSL / TLS.",
      ],
    ];
    for (const [options, kind, message] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      const broker = await serve(options);
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      expect(await refusal(open(broker.port))).toMatchObject({ kind, message });
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      await broker.idle();
    }
  });

  test("tells a broker without TLS apart", async () => {
    const broker = await serve({ greeting: -10_103 });
    expect((await refusal(open(broker.port, {}, { tls: { mode: "require" } }))).message).toContain("does not use TLS");
  });

  test("shows no word of the server that holds the password", async () => {
    const broker = await serve({ signIn: failing(-9, `for ${PASSWORD}`) });
    expect((await refusal(open(broker.port))).message).not.toContain(PASSWORD);
  });

  test("waits 8 seconds for each answer", async () => {
    const original = setTimeout;
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    for (const options of [{ greeting: "hold" }, { signIn: "hold" }] as const) {
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      const broker = await serve(options);
      const caller = signal();
      const clock = spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, ms?: number) =>
        original(work, ms === 8_000 ? 50 : ms)) as typeof setTimeout);
      const time = spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms === 8_000 ? 50 : ms));
      const opening = refusal(Session.open(endpointAt(broker.port), LOOPBACK_EGRESS, caller));
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      const refused = await opening.finally(() => {
        clock.mockRestore();
        time.mockRestore();
      });
      expect([refused.kind, refused.message]).toEqual(["connection", NO_ANSWER]);
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      await broker.idle();
    }
  });

  test("that is stopped at any step closes its socket at once", async () => {
    for (const options of [{ greeting: "hold" }, { signIn: "hold" }] as const) {
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      const broker = await serve(options);
      const stop = new AbortController();
      const opening = refusal(Session.open(endpointAt(broker.port), LOOPBACK_EGRESS, stop.signal));
      setTimeout(() => stop.abort(), 30);
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      expect((await opening).kind).toBe("cancelled");
      // oxlint-disable-next-line no-await-in-loop -- each broker is its own.
      await broker.idle();
    }
  });

  test("reads no more than 64 KiB for its answer", async () => {
    const broker = await serve({ signIn: Buffer.alloc(SIGN_IN_MAX_BYTES + 1) });
    expect(await refusal(open(broker.port))).toBeInstanceOf(MalformedError);
  });
});

describe("a broker that hands its clients over to another port", () => {
  test("is followed to that port of the same host, once and without a greeting", async () => {
    const other = await serve({ handedOver: true });
    const broker = await serve({ greeting: other.port });
    const session = await open(broker.port);
    expect([broker.signIns, other.signIns]).toEqual([[], [["demodb", "alice", PASSWORD]]]);
    await session.leave();
    await broker.idle();
  });

  test("is refused through a tunnel, which reaches one port alone", async () => {
    const broker = await serve({ greeting: 34_001 });
    const refused = await refusal(open(broker.port, {}, { tunnelFarEnd: { host: "db", port: 33_000 } }));
    expect(refused).toMatchObject({ kind: "config" });
    expect(refused.message).toContain("port 34001");
  });
});

describe("a request", () => {
  test("runs a statement and reads its rows, the encoding of a column before that of the field", async () => {
    const broker = await serve({
      facts: { charset: "iso88591" },
      script: () => ({
        columns: [CHARSET.iso, CHARSET.utf8, CHARSET.euckr, 0].map((charset) => ({
          name: `c${charset}`,
          type: TYPE.varchar,
          charset,
        })),
        rows: [Array.from({ length: 4 }, () => Buffer.from([0xc7, 0xd1, 0]))],
      }),
    });
    // The database says iso88591 and holds EUC-KR, which the field says.
    const session = await open(broker.port, { textEncoding: "euc-kr" });
    expect(session.charset).toBe(charsetOf("euc-kr"));
    const read = await session.prepare(sql("SELECT 1"), true, asking);
    const { page, total } = await session.execute(read, executing);
    expect([total, page?.rows]).toEqual([1, [["한", "\ufffd\ufffd", "한", "한"]]]);
    await session.closeHandle(read, true, asking);
    await session.leave();
    expect(broker.functions()).toEqual([2, 3, 6, 31]);
  });

  test("that is refused leaves the connection to the next, and the place comes from the server's words", async () => {
    const broker = await serve({
      script: (text) => (text === "bad" ? { prepareError: { code: -493, message: "Syntax: here" } } : undefined),
    });
    const session = await open(broker.port);
    const positionIn = (words: string): number => words.length;
    expect(await refusal(session.prepare(sql("bad"), true, { ...asking, positionIn }))).toMatchObject({
      kind: "query",
      message: "Syntax: here",
      facts: { engineCode: "-493", position: 12 },
    });
    expect((await session.prepare(sql("SELECT 1"), true, asking)).type).toBe(21);
    await session.leave();
  });

  test("whose answer cannot be read, or that comes unasked, ends the connection", async () => {
    const broker = await serve({ intercept: ({ fn }) => (fn === 2 ? int(1) : undefined) });
    const session = await open(broker.port);
    expect(await refusal(session.prepare(sql("SELECT 1"), true, asking))).toBeInstanceOf(MalformedError);
    expect(session.usable).toBe(false);
    const other = await open(broker.port);
    broker.push(Buffer.alloc(12));
    await broker.idle();
    expect(other.usable).toBe(false);
    expect(await refusal(other.end(false, asking))).toBeInstanceOf(ConnectionLostError);
  });

  test("that finds its turn gone is not sent", async () => {
    const broker = await serve({ script: () => ({ preparesFor: 40 }) });
    const session = await open(broker.port);
    const first = session.prepare(sql("one"), true, asking);
    const gone = new CubridError("transaction-lost", "gone");
    const second = session.prepare(sql("two"), true, {
      ...asking,
      ready: () => {
        throw gone;
      },
    });
    const stop = new AbortController();
    const third = session.prepare(sql("three"), true, { signal: stop.signal, ready: () => {} });
    stop.abort();
    expect(await refusal(third)).toMatchObject({ message: "The statement was cancelled before it was sent." });
    expect(await refusal(second)).toBe(gone);
    await first;
    expect(broker.statements()).toEqual(["one"]);
    await session.leave();
  });

  test("that ends the transaction by a deadlock or a lost database is remembered", async () => {
    const broker = await serve({ script: (text) => ({ error: { code: Number(text), message: "aborted" } }) });
    const session = await open(broker.port);
    for (const [code, ended] of [
      [-670, undefined],
      [-72, -72],
      [-111, -111],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
      const read = await session.prepare(sql(String(code)), false, asking);
      // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
      await refusal(session.execute(read, executing));
      expect(session.rolledBackBy).toBe(ended);
    }
    await session.leave();
  });
});

test("something nobody waits for ends within two seconds, or the connection does", async () => {
  const broker = await serve({ intercept: ({ fn }) => (fn === 6 ? "hold" : undefined) });
  const session = await open(broker.port);
  await session.tidy((each) => session.end(false, each));
  expect(session.usable).toBe(true);
  await session.tidy((each) => session.closeHandle({ handle: 1, type: 21, columns: [] }, true, each));
  // Its own end is a turn of the clock behind the wait for it.
  await Bun.sleep(20);
  expect(session.usable).toBe(false);
});

test("a part of a large object longer than was asked for is no answer", async () => {
  const broker = await serve({
    intercept: ({ fn, args }) =>
      fn === 37 ? Buffer.concat([int(3), Buffer.from("abc"), args[0] as Buffer]) : undefined,
  });
  const session = await open(broker.port);
  expect(String(await session.readLob(sql("x"), 0, 3, asking))).toBe("abc");
  expect(await refusal(session.readLob(sql("x"), 0, 2, asking))).toBeInstanceOf(MalformedError);
});
