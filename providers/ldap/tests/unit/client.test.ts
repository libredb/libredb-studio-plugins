/** The connections of a session: how many there are, which one a call takes, and how often a password is sent. */
import { describe, expect, test } from "bun:test";
import { BOUNDS } from "../../src/bounds";
import type { Client, Reader } from "../../src/client";
import { EVERY_ENTRY } from "../../src/filter";
import { readFew } from "../../src/search";
import { type Ending, resultAnswer, type Script } from "../helpers/ldap-server";
import { clientOf, failure, type LineOptions, PASSWORD, scripted, SIGN_IN, timeOf, until } from "../helpers/line";

const ROOT_SEARCH = { base: "", scope: "base", filter: EVERY_ENTRY.bytes, attributes: [] } as const;
const readRoot = (reader: Reader) => readFew(reader, ROOT_SEARCH);

async function session(script: Script = {}, options: LineOptions = { connection: SIGN_IN }) {
  const server = await scripted(script);
  const client = clientOf(server.port, options);
  const read = (of: Client = client) => readRoot(of.reader(timeOf()));
  return { server, client, read };
}

const refusing =
  (ending: Ending): Script["answers"] =>
  ({ id, name }) =>
    name === "bind" ? resultAnswer(id, 0x61, ending) : "usual";

describe("a refused password", () => {
  // Security: a server counts wrong passwords and locks the account behind them.
  test("is sent once over ten calls, one after the other and together", async () => {
    const { server, read } = await session({ answers: refusing({ code: 49, text: `no: ${PASSWORD}` }) });
    const calls = [
      await failure(read()),
      await failure(read()),
      ...(await Promise.all(Array.from({ length: 8 }, () => failure(read())))),
    ];
    for (const call of calls) {
      expect(call.kind).toBe("authentication");
      expect(call.message).toStartWith("The server refused User or Password.");
      expect(call.message).not.toContain(PASSWORD);
    }
    expect(server.names()).toEqual(["bind"]);
  });

  test("is sent once where the calls come together from the start", async () => {
    const { server, read } = await session({ answers: refusing({ code: 49 }) });
    await Promise.all(Array.from({ length: 10 }, () => failure(read())));
    expect(server.names()).toEqual(["bind"]);
  });

  test("is told apart from a failure that may pass", async () => {
    const { server, read } = await session({ answers: refusing({ code: 51 }) });
    await failure(read());
    await failure(read());
    expect(server.names()).toEqual(["bind", "bind"]);
  });
});

describe("the connection", () => {
  test("is one for calls that follow each other", async () => {
    const { server, read } = await session();
    for (let round = 0; round < 5; round += 1) {
      // oxlint-disable-next-line no-await-in-loop -- the calls follow each other.
      await read();
    }
    expect(server.names()).toEqual(["bind", ...Array(5).fill("search")]);
  });

  test("is one each for calls that come together, and one is kept", async () => {
    const { server, client } = await session();
    const reader = client.reader(timeOf());
    const held = await Promise.all([1, 2, 3].map(() => reader.take(async () => undefined)));
    expect(server.connections).toBe(3);
    for (const { connection } of held) reader.giveBack(connection);
    await until(() => server.open === 1);
  });

  test("that the server closed while it was idle is dialled once more", async () => {
    const { server, read } = await session();
    await read();
    server.drop();
    await Bun.sleep(5);
    expect((await read()).entries).toHaveLength(1);
    expect(server.connections).toBe(2);
  });

  test("that ends as it is used again is dialled once more, and only once", async () => {
    let count = 0;
    const { server, read } = await session({
      answers: ({ name }) => {
        if (name !== "search") return "usual";
        count += 1;
        return count === 1 ? "usual" : "close";
      },
    });
    await read();
    expect(await failure(read())).toMatchObject({ kind: "connection" });
    expect(server.names()).toEqual(["bind", "search", "search", "bind", "search"]);
  });

  test("that broke within an answer is not dialled again", async () => {
    let count = 0;
    const { server, read } = await session({
      answers: ({ id, name }) => {
        if (name !== "search") return "usual";
        count += 1;
        return count === 1 ? "usual" : resultAnswer(id + 1, 0x65);
      },
    });
    await read();
    expect(await failure(read())).toMatchObject({ kind: "connection" });
    expect(server.connections).toBe(1);
  });

  test("of a call whose work failed ends, and the next call has another", async () => {
    const { server, client, read } = await session();
    const work = async (): Promise<never> => {
      throw new Error("mine");
    };
    expect((await failure(client.reader(timeOf()).take(work))).message).toBe("mine");
    await until(() => server.open === 0);
    await read();
    expect(server.connections).toBe(2);
  });
});

describe("a close", () => {
  test("ends what is idle and what is out, and nothing is dialled behind it", async () => {
    const { server, client, read } = await session({
      answers: ({ name }, { requests }) => (name === "search" && requests.length > 2 ? "silent" : "usual"),
    });
    await read();
    const out = failure(read());
    await until(() => server.searches().length === 2);
    client.close();
    expect(await out).toEqual({ kind: "connection", message: "The connection was closed." });
    expect(await failure(read())).toMatchObject({ kind: "connection" });
    await until(() => server.open === 0);
    expect(server.connections).toBe(1);
  });

  test("ends a dial that is out", async () => {
    const { server, client, read } = await session({ answers: () => "silent" });
    const out = failure(read());
    await until(() => server.requests.length === 1);
    client.close();
    expect((await out).kind).not.toBe("none");
    await until(() => server.open === 0);
  });
});

describe("the time of a call", () => {
  test("is checked before a connection is taken, and holds while another call signs in", async () => {
    const { server, client } = await session({ answers: () => "silent" });
    expect(await failure(readRoot(client.reader(timeOf({ forMs: -1 }))))).toMatchObject({ kind: "timeout" });
    expect(await failure(readRoot(client.reader(timeOf({ signal: AbortSignal.abort() }))))).toMatchObject({
      kind: "cancelled",
    });
    expect(server.connections).toBe(0);
    const first = failure(readRoot(client.reader(timeOf({ forMs: 200 }))));
    await until(() => server.requests.length === 1);
    expect(await failure(readRoot(client.reader(timeOf({ forMs: 20 }))))).toEqual({
      kind: "timeout",
      message: "The time of the test is over.",
    });
    const stop = new AbortController();
    const second = failure(readRoot(client.reader(timeOf({ signal: stop.signal }))));
    stop.abort();
    expect(await second).toMatchObject({ kind: "cancelled" });
    await first;
    expect(server.names()).toEqual(["bind"]);
  });

  test("bounds a request at a minute, and says whose bound it was", () => {
    const client = clientOf(1);
    const long = client.reader(timeOf({ forMs: 600_000 })).wait();
    expect(long.until - Date.now()).toBeWithin(BOUNDS.requestMs - 1_000, BOUNDS.requestMs + 1);
    expect(long.late).toBe("The server did not answer within 60 s.");
    expect(client.reader(timeOf({ forMs: 1_000 })).wait().late).toBe("The time of the test is over.");
  });

  test("the bytes of a call end at 32 MiB", () => {
    const reader = clientOf(1).reader(timeOf());
    reader.count(BOUNDS.callBytes);
    expect(() => reader.count(1)).toThrow("The answer passed 32 MiB.");
  });
});
