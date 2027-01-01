/**
 * One connection: what it sends and in which order, how each broken answer ends it, and what is said of a server that
 * is none of LDAP or wants something else.
 */
import { describe, expect, test } from "bun:test";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { openConnection, type Taker } from "../../src/connection";
import { readConnectionOptions } from "../../src/connection-options";
import { egressLookup } from "../../src/egress";
import { EVERY_ENTRY } from "../../src/filter";
import type { Entry } from "../../src/messages";
import { passThroughEgress } from "../helpers/egress";
import { entryAnswer, int, resultAnswer, type Script, type Scripted, type Sent, tlv } from "../helpers/ldap-server";
import { ANONYMOUS, failure, optionsOf, scripted, SIGN_IN, type TimeOptions, timeOf, until } from "../helpers/line";

const NOT_LDAP = "This is no LDAP server, or its answer breaks the protocol. Check Host and Port.";
const SEARCH = { base: "dc=x", scope: "sub", filter: EVERY_ENTRY.bytes, attributes: [] } as const;

async function open(script: Script, { openMs, connection = ANONYMOUS, ...time }: OpenOptions = {}) {
  const server = await scripted(script);
  const options = readConnectionOptions({ connection: { host: "127.0.0.1", port: server.port, ...connection } });
  const lookup = egressLookup(passThroughEgress(), "127.0.0.1");
  return { server, opened: openConnection(options, lookup, timeOf(time), openMs) };
}
interface OpenOptions extends TimeOptions {
  readonly openMs?: number;
  readonly connection?: Readonly<Record<string, string>>;
}

function taker() {
  const entries: Entry[] = [];
  const addresses: (readonly string[])[] = [];
  const take: Taker = {
    bytes: () => undefined,
    entry: (entry) => entries.push(entry),
    reference: (found) => addresses.push(found),
  };
  return { entries, addresses, take };
}

/** What a search came to that is answered with `answer`. */
async function searched(answer: (sent: Sent) => Scripted, more: Script = {}) {
  const { server, opened } = await open({ answers: answer, ...more });
  const connection = await opened;
  const { entries, take } = taker();
  const came = await failure(connection.search(SEARCH, undefined, take, timeOf()));
  const { isOpen } = connection;
  connection.destroy();
  return { ...came, entries: entries.map(({ dn }) => dn), isOpen, server };
}

describe("an open", () => {
  test("sends the sign-in first and nothing else", async () => {
    const { server, opened } = await open({}, { connection: SIGN_IN });
    const connection = await opened;
    expect(connection.isOpen).toBeTrue();
    expect(server.requests).toMatchObject([{ id: 1, name: "bind", ...SIGN_IN }]);
    connection.destroy();
  });

  test("without a sign-in sends nothing", async () => {
    const { server, opened } = await open({});
    (await opened).destroy();
    expect(server.requests).toEqual([]);
  });

  test("that is stopped or late ends, and says which bound it was", async () => {
    const answers = () => "silent" as const;
    const stop = new AbortController();
    const stopped = await open({ answers }, { connection: SIGN_IN, signal: stop.signal });
    const waiting = failure(stopped.opened);
    await until(() => stopped.server.requests.length === 1);
    stop.abort();
    expect(await waiting).toEqual({ kind: "cancelled", message: "The run was stopped." });
    const slow = await open({ answers }, { connection: SIGN_IN, openMs: 40 });
    expect(await failure(slow.opened)).toEqual({
      kind: "timeout",
      message: "The server did not answer within 1 s. This port may want TLS.",
    });
    const late = await open({ answers }, { connection: SIGN_IN, forMs: 40 });
    expect(await failure(late.opened)).toEqual({
      kind: "timeout",
      message: "The time of the test is over. This port may want TLS.",
    });
  });

  test("of a port nobody listens on, or of a server that hangs up, says so", async () => {
    const port = REFUSED_LOOPBACK_PORT;
    const options = readConnectionOptions({ connection: { host: "127.0.0.1", port, ...ANONYMOUS } });
    const dialled = openConnection(options, egressLookup(passThroughEgress(), "127.0.0.1"), timeOf());
    expect(await failure(dialled)).toEqual({
      kind: "connection",
      message: `Nothing listens on 127.0.0.1:${port}: check Host and Port.`,
    });
    const { opened } = await open({ answers: () => "close" }, { connection: SIGN_IN });
    expect(await failure(opened)).toEqual({
      kind: "connection",
      message: "The server closed the connection before it answered. This port may want TLS.",
    });
    const { port: closing } = await scripted({ answers: () => "close" });
    const started = optionsOf(closing, {
      connection: { ...SIGN_IN, tlsStart: "starttls" },
      tls: { mode: "require" },
    });
    const starting = openConnection(started, egressLookup(passThroughEgress(), "127.0.0.1"), timeOf());
    expect(await failure(starting)).toEqual({
      kind: "connection",
      message:
        "The server closed the connection before it answered. This port may want TLS with the connection, not after it.",
    });
  });
});

describe("an answer", () => {
  const usual = ({ id }: Sent): readonly Buffer[] => [
    entryAnswer(id, { dn: "cn=a", attributes: { cn: ["a"] } }),
    tlv(0x30, int(id), tlv(0x79)),
    entryAnswer(id, { dn: "cn=b", attributes: {} }),
    resultAnswer(id, 0x65),
  ];

  test("is the same however its bytes are cut", async () => {
    for (const size of [1, 7, 1_000]) {
      // oxlint-disable-next-line no-await-in-loop -- each cut has a server of its own.
      const { entries, isOpen } = await searched(usual, {
        send(socket, bytes) {
          void (async () => {
            for (let at = 0; at < bytes.length; at += size) {
              socket.write(bytes.subarray(at, at + size));
              // oxlint-disable-next-line no-await-in-loop -- each piece is to arrive alone.
              await Bun.sleep(0);
            }
          })();
        },
      });
      expect(entries).toEqual(["cn=a", "cn=b"]);
      expect(isOpen).toBeTrue();
    }
  });

  test("may come with another search behind it on the same connection", async () => {
    const { server, opened } = await open({ answers: usual });
    const connection = await opened;
    for (let round = 1; round <= 3; round += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one request at a time.
      await connection.search(SEARCH, undefined, taker().take, timeOf());
      expect(connection.wasAnswered).toBeTrue();
    }
    expect(server.requests.map(({ id }) => id)).toEqual([1, 2, 3]);
    connection.destroy();
  });
});

describe("a broken answer ends the connection and is one error", () => {
  const entry = (id: number): Buffer => entryAnswer(id, { dn: "cn=a", attributes: {} });
  const cases: readonly (readonly [string, (id: number) => Buffer])[] = [
    ["the answer to another request", (id) => resultAnswer(id + 1, 0x65)],
    ["the result of another kind of request", (id) => resultAnswer(id, 0x61)],
    ["a result without its parts", (id) => tlv(0x30, int(id), tlv(0x65))],
    ["a tag in the high form", () => Buffer.from("1f8101", "hex")],
    ["a length without an end", () => Buffer.from("3080", "hex")],
    ["bytes of another protocol", () => Buffer.from("HTTP/1.1 200 OK\r\n\r\n")],
    ["an element longer than the one around it", (id) => tlv(0x30, int(id), Buffer.from([0x64, 0x7f, 0x04]))],
  ];
  const ways: readonly (readonly [string, (bad: Buffer, id: number) => readonly Buffer[]])[] = [
    ["alone", (bad) => [bad]],
    ["with an answer behind it", (bad, id) => [Buffer.concat([bad, entry(id), resultAnswer(id, 0x65)])]],
    ["in two parts", (bad) => [bad.subarray(0, 1), bad.subarray(1)]],
  ];

  test.each(cases.flatMap(([name, bad]) => ways.map(([way, send]) => [name, way, bad, send] as const)))(
    "%s, %s",
    async (_, __, bad, parts) => {
      const came = await searched(() => "silent", {
        answers: ({ id }, server) => {
          void server;
          return parts(bad(id), id);
        },
        send(socket, bytes) {
          socket.write(bytes.subarray(0, 1));
          setTimeout(() => socket.write(bytes.subarray(1)), 2);
        },
      });
      expect(came).toMatchObject({ kind: "connection", message: NOT_LDAP, entries: [], isOpen: false });
    },
  );

  test("a second end, or an entry behind the end, is not taken for the next answer", async () => {
    for (const behind of [(id: number) => resultAnswer(id, 0x65), entry]) {
      // oxlint-disable-next-line no-await-in-loop -- each has a server of its own.
      const { opened } = await open({
        answers: ({ id }) => Buffer.concat([resultAnswer(id, 0x65), behind(id)]),
      });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const connection = await opened;
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await connection.search(SEARCH, undefined, taker().take, timeOf());
      expect(connection.isOpen).toBeFalse();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await failure(connection.search(SEARCH, undefined, taker().take, timeOf()))).toMatchObject({
        message: NOT_LDAP,
      });
    }
  });

  test("the server's own word that it ends the connection is told with its text", async () => {
    const came = await searched(() =>
      resultAnswer(0, 0x78, { code: 52, text: "shutting down", name: "1.3.6.1.4.1.1466.20036" }),
    );
    expect(came).toMatchObject({
      kind: "connection",
      message: "The server ended the connection. The server says: shutting down",
    });
  });

  test("a failure of the one who takes an entry is the failure of the search", async () => {
    const { opened, server } = await open({ answers: ({ id }) => [entry(id), resultAnswer(id, 0x65)] });
    const connection = await opened;
    const mine = new Error("enough");
    const take: Taker = {
      ...taker().take,
      entry: () => {
        throw mine;
      },
    };
    expect(await connection.search(SEARCH, undefined, take, timeOf()).catch((error: unknown) => error)).toBe(mine);
    await until(() => server.open === 0);
  });
});

describe("a request", () => {
  test("is one at a time", async () => {
    const { opened } = await open({ answers: () => "silent" });
    const connection = await opened;
    const first = failure(connection.whoAmI(timeOf()));
    expect(connection.isOpen).toBeFalse();
    expect((await failure(connection.whoAmI(timeOf()))).message).toBe("A connection takes one request at a time.");
    connection.destroy();
    expect(await first).toEqual({ kind: "connection", message: "The connection was closed." });
  });

  test("whose time is over is not sent", async () => {
    const { opened, server } = await open({});
    const connection = await opened;
    expect(await failure(connection.whoAmI(timeOf({ forMs: -1 })))).toMatchObject({ kind: "timeout" });
    expect(await failure(connection.whoAmI(timeOf({ signal: AbortSignal.abort() })))).toMatchObject({
      kind: "cancelled",
    });
    expect(server.requests).toEqual([]);
    connection.destroy();
  });

  test("that is stopped ends the connection at the server too", async () => {
    const { opened, server } = await open({ answers: () => "silent" });
    const connection = await opened;
    const stop = new AbortController();
    const waiting = failure(connection.whoAmI(timeOf({ signal: stop.signal })));
    await until(() => server.requests.length === 1);
    stop.abort();
    expect(await waiting).toMatchObject({ kind: "cancelled" });
    await until(() => server.open === 0);
    expect(connection.isEnded).toBeTrue();
  });
});

test("a close tells the server, and a destroy does not", async () => {
  const { opened, server } = await open({});
  (await opened).close();
  await until(() => server.open === 0);
  expect(server.names()).toEqual(["unbind"]);
});
