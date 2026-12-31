/**
 * The client against a server on a real socket: what a request holds, what each way it can fail becomes, and that
 * nothing opens a topic without its proof.
 */
import { describe, expect, test } from "bun:test";
import type { ServerResponse } from "node:http";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { type Opening, openingFor } from "../../src/opening";
import type { QuietRequest } from "../../src/requests";
import { after, connected, failureOf } from "../helpers/client";
import { BASIC, TOKEN } from "../helpers/credentials";
import { passThroughEgress, throwingEgress } from "../helpers/egress";
import { brokerSettings, fakePulsar, page, reason, texts } from "../helpers/pulsar-server";

const topic = { tenant: "acme", namespace: "shop", topic: "orders" };
const TOPICS = { "acme/shop/orders": { ledgers: [["7", texts(3)]] as const } };
const VERSION: QuietRequest = { name: "version" };
const LEADER: QuietRequest = { name: "leader" };
const at = (entry: number, name: "entry" | "entry-head" = "entry") => ({
  name,
  topic,
  ledger: BigInt(7),
  entry: BigInt(entry),
});
const OPEN = { mayOpen: true, readOnly: false };

test.each<[string, Record<string, string>, string | undefined]>([
  ["a token", { password: TOKEN }, `Bearer ${TOKEN}`],
  ["a password", BASIC, `Basic ${Buffer.from(`${BASIC.user}:${BASIC.password}`).toString("base64")}`],
  ["nothing", {}, undefined],
])("a request carries %s in its header and nowhere else", async (_what, connection, authorization) => {
  const { server, reader } = await connected({ topics: TOPICS }, connection);
  const own = reader();
  expect(await own.read(VERSION)).toBe("5.0.2");
  await own.entry(at(0), await openingFor(own, topic, OPEN));
  expect(server.asked()).toEqual(["version", "entry"]);
  for (const { headers, path } of server.requests) {
    expect(headers.authorization).toBe(authorization);
    expect(headers["user-agent"]).toBe("LibreDB-Studio");
    expect(path).not.toContain(TOKEN);
  }
});

test("a JSON answer keeps every digit, and a setting nobody made is null", async () => {
  const { server, reader } = await connected();
  server.answers.set("leader", { body: '{"n":9007199254740993}' });
  expect(JSON.stringify(await reader().read(LEADER))).toBe('{"n":9007199254740993}');
  const EXPIRY: QuietRequest = { name: "subscription-expiry", tenant: "acme", namespace: "shop" };
  for (const status of [200, 204]) {
    server.answers.set("subscription-expiry", { status, body: "" });
    // oxlint-disable-next-line no-await-in-loop -- one answer after another.
    expect(await reader().read(EXPIRY)).toBeNull();
  }
  server.answers.set("leader", { status: 204, body: "" });
  expect((await failureOf(reader().read(LEADER))).kind).toBe("database");
});

describe("an entry", () => {
  test("is its body and its headers by their short names", async () => {
    const { reader } = await connected({
      topics: { "acme/shop/orders": { ledgers: [["7", [{ headers: { property: '{"a":"é"}' }, body: "hello" }]]] } },
    });
    const own = reader();
    const entry = await own.entry(at(0), await openingFor(own, topic, OPEN));
    if (typeof entry === "string") throw new Error(entry);
    expect([entry.body.toString(), entry.bodyCut, entry.headersCut]).toEqual(["hello", false, false]);
    expect(Object.fromEntries(entry.headers)).toEqual({
      "message-id": "7:0",
      "publish-time": "2026-12-29T14:47:17.238Z",
      property: '{"a":"é"}',
    });
  });

  test("says where one of its headers is longer than is kept", async () => {
    const { reader } = await connected({
      topics: { "acme/shop/orders": { ledgers: [["7", [{ headers: { "partition-key": "k".repeat(1_100) } }]]] } },
    });
    const own = reader();
    const entry = await own.entry(at(0), await openingFor(own, topic, OPEN));
    if (typeof entry === "string") throw new Error(entry);
    expect([entry.headersCut, entry.headers.get("partition-key")?.length]).toEqual([true, 1_024]);
  });

  test("is cut at 8 MiB and not refused", async () => {
    const { reader } = await connected({
      topics: { "acme/shop/orders": { ledgers: [["7", [{ body: Buffer.alloc(9 * 1_048_576) }]]] } },
    });
    const own = reader();
    const entry = await own.entry(at(0), await openingFor(own, topic, OPEN));
    if (typeof entry === "string") throw new Error(entry);
    expect([entry.body.length, entry.bodyCut]).toEqual([8 * 1_048_576, true]);
  });

  test("is gone with its ledger, and unanswered where the web server answers in its place", async () => {
    const { server, reader } = await connected({ topics: TOPICS });
    const own = reader();
    const opening = await openingFor(own, topic, OPEN);
    const ask = async (name: "entry" | "entry-head") => own.entry(at(0, name), opening);
    const cases = [
      [reason(404, "Message id not found"), "gone"],
      [reason(500, "Message: LastConfirmedEntry is 6:19 when reading entry 20"), "gone"],
      [page(431), "unanswered"],
      [page(500), "unanswered"],
    ] as const;
    for (const [answer, outcome] of cases) {
      for (const name of ["entry", "entry-head"] as const) {
        server.answers.set(name, answer);
        // oxlint-disable-next-line no-await-in-loop -- one answer after another.
        expect(await ask(name)).toBe(outcome);
      }
    }
    server.answers.set("entry", reason(500, "MARKER"));
    const before = server.requests.length;
    expect(await ask("entry")).toBe("unanswered");
    // Asked for twice, since the topic may have been closed at that moment.
    expect(server.requests).toHaveLength(before + 2);
    server.answers.set("entry", reason(404, "Topic MARKER not found"));
    expect((await failureOf(ask("entry"))).message).toBe("The topic does not exist.");
  });
});

test("an entry without an answer in its own time is unanswered, and its socket is closed", async () => {
  const server = await fakePulsar({ topics: TOPICS, answers: { entry: () => "stall" } });
  after(() => server.close());
  const options = readConnectionOptions({ connection: { host: "127.0.0.1", port: server.port } });
  const client = createClient(options, passThroughEgress(), 60);
  after(() => client.close());
  const own = client.reader(new AbortController().signal, () => 10_000);
  expect(await own.entry(at(0), await openingFor(own, topic, OPEN))).toBe("unanswered");
  while (server.sockets.open > 0) {
    // oxlint-disable-next-line no-await-in-loop -- waits until the server saw the socket close.
    await new Promise(setImmediate);
  }
  // With less time left than an entry may take, it is the call that is late.
  const late = client.reader(new AbortController().signal, () => 40);
  expect((await failureOf(late.entry(at(0), await openingFor(late, topic, OPEN)))).kind).toBe("timeout");
});

describe("the settings of a broker", () => {
  const SECRET = "SECRET-OF-THE-BROKER";

  test("are read for one number, also where they repeat the sign-in of this connection", async () => {
    // A superuser's token can be the one the broker signs in with.
    const { server, reader } = await connected({}, { password: SECRET });
    const own = reader();
    expect(await own.read({ name: "broker-settings" })).toBe(0);
    server.answers.set("broker-settings", brokerSettings("10080"));
    expect(await own.read({ name: "broker-settings" })).toBe(10_080);
  });

  test("give no part of themselves where that is no number, or where they cannot be read", async () => {
    const { server, reader } = await connected();
    const own = reader();
    for (const other of [SECRET, `7 ${SECRET}`, { [SECRET]: 7 }, [SECRET], "-1", "", null]) {
      server.answers.set("broker-settings", brokerSettings(other));
      // oxlint-disable-next-line no-await-in-loop -- one answer after another.
      expect(await own.read({ name: "broker-settings" })).toBeUndefined();
    }
    for (const answer of [{ body: `{"a": ${SECRET}` }, { body: SECRET }, reason(500, SECRET), reason(403, SECRET)]) {
      server.answers.set("broker-settings", answer);
      // oxlint-disable-next-line no-await-in-loop -- one answer after another.
      const error = await failureOf(own.read({ name: "broker-settings" }));
      expect(Bun.inspect(error)).not.toContain(SECRET);
    }
  });
});

describe("a request that opens a topic", () => {
  test("is not sent without the proof of this reader for this topic", async () => {
    const { server, reader } = await connected({ topics: TOPICS });
    const own = reader();
    const others = await openingFor(reader(), topic, OPEN);
    const elsewhere = await openingFor(own, { ...topic, topic: "other" }, OPEN);
    for (const opening of [others, elsewhere, {} as Opening]) {
      for (const work of [
        () => own.entry(at(0), opening),
        () => own.entry(at(0, "entry-head"), opening),
        () => own.open({ name: "ledgers", topic }, opening),
        () => own.open({ name: "stats", topic }, opening),
        () => own.open({ name: "at-time", topic, ms: 1 }, opening),
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one request after another.
        await expect(work()).rejects.toThrow("without the proof");
      }
    }
    await expect(own.read({ name: "ledgers", topic } as never)).rejects.toThrow("not a quiet one");
    expect(server.asked()).toEqual([]);
  });

  test("is not sent once its run was stopped, not even where the stop comes during the lookup", async () => {
    const server = await fakePulsar({ topics: TOPICS });
    after(() => server.close());
    const held: (() => void)[] = [];
    const client = createClient(
      readConnectionOptions({ connection: { host: "localhost", port: server.port, password: TOKEN } }),
      {
        lookup: () =>
          ((_host: string, options: { all?: boolean }, callback: (...of: unknown[]) => void) => {
            held.push(() =>
              options.all === true
                ? callback(null, [{ address: "127.0.0.1", family: 4 }])
                : callback(null, "127.0.0.1", 4),
            );
          }) as never,
      },
    );
    after(() => client.close());
    const stop = new AbortController();
    const own = client.reader(stop.signal, () => 10_000);
    const opening = await openingFor(own, topic, OPEN);
    const entries = Array.from({ length: 12 }, (_, entry) => failureOf(own.entry(at(entry), opening)));
    while (held.length < 8) {
      // oxlint-disable-next-line no-await-in-loop -- waits until every socket asked for its address.
      await new Promise(setImmediate);
    }
    stop.abort();
    for (const { kind, message } of await Promise.all(entries)) {
      expect([kind, message]).toEqual(["cancelled", "The run was stopped."]);
    }
    for (const answer of held) answer();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await failureOf(own.entry(at(0), opening))).toMatchObject({ kind: "cancelled" });
    expect(server.asked()).toEqual([]);
  });
});

describe("an answer that is none", () => {
  test.each([
    ["no JSON", { body: "<html>MARKER</html>" }, "connection", "The server is no Pulsar broker or proxy."],
    [
      "an encoding nobody asked for",
      { headers: { "content-encoding": "br" } },
      "connection",
      "The server is no Pulsar",
    ],
    [
      "too deep",
      { body: `${"[".repeat(33)}${"]".repeat(33)}` },
      "byte-budget-refusal",
      "The answer nests deeper than 32",
    ],
    [
      "too many",
      { body: `[${"0,".repeat(1_000_000)}0]` },
      "byte-budget-refusal",
      "The answer holds more than 1,000,000",
    ],
    ["a refused sign-in", page(401), "authentication", "The server refused the sign-in"],
    ["a refused right", reason(401, "MARKER"), "permission", "This user may not read which broker leads."],
  ])("%s", async (_what, answer, kind, sentence) => {
    const { server, reader } = await connected();
    server.answers.set("leader", answer);
    const failure = await failureOf(reader().read(LEADER));
    expect(failure.kind).toBe(kind as never);
    expect(failure.message).toStartWith(sentence);
    expect(failure.message).not.toContain("MARKER");
  });

  test("a redirect is not followed, and its address is not told", async () => {
    const { server: other } = await connected();
    const { server, reader } = await connected();
    server.answers.set("leader", {
      status: 307,
      headers: { location: `http://127.0.0.1:${other.port}/admin/v2/brokers/leaderBroker` },
    });
    const { kind, message } = await failureOf(reader().read(LEADER));
    expect([kind, message]).toEqual([
      "connection",
      "The address answers with a redirect, and Studio does not follow it. Either another broker serves this topic: enter the address of the Pulsar proxy. Or the address takes TLS alone: choose an SSL mode under SSL / TLS.",
    ]);
    expect(other.requests).toEqual([]);
  });

  test("that repeats the sign-in is not shown, escaped or not", async () => {
    const { server, reader } = await connected();
    for (const body of [JSON.stringify([TOKEN]), `["${TOKEN.replace("a", "\\u0061")}"]`]) {
      server.answers.set("tenants", { body });
      // oxlint-disable-next-line no-await-in-loop -- one answer after another.
      const { message } = await failureOf(reader().read({ name: "tenants" }));
      expect(message).toStartWith("The server's answer repeats what this connection signs in with");
      expect(message).not.toContain(TOKEN);
    }
  });
});

describe("a request that gets no answer", () => {
  test("ends with its time", async () => {
    const { server, reader } = await connected({ answers: { leader: () => "stall" } });
    expect(await failureOf(reader(undefined, () => 60).read(LEADER))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer in 1 second.",
    });
    expect(await failureOf(reader(undefined, () => 0).read(LEADER))).toMatchObject({ kind: "timeout" });
    expect(server.asked()).toEqual(["leader"]);
  });

  test("ends with its signal, in the words of a stop or of the call's time", async () => {
    const { reader } = await connected({ answers: { leader: () => "stall" } });
    for (const [why, kind] of [
      [undefined, "cancelled"],
      [new DOMException("", "TimeoutError"), "timeout"],
    ] as const) {
      const stop = new AbortController();
      const failure = failureOf(reader(stop.signal).read(LEADER));
      setTimeout(() => stop.abort(why), 20);
      // oxlint-disable-next-line no-await-in-loop -- one stop after another.
      expect((await failure).kind).toBe(kind);
    }
  });

  test("ends with the client", async () => {
    const { client, reader } = await connected({ answers: { leader: () => "stall" } });
    const failure = failureOf(reader().read(LEADER));
    setTimeout(() => client.close(), 20);
    expect(await failure).toMatchObject({
      kind: "connection",
      message: "The connection was closed before the server answered.",
    });
  });

  test("of a server that is not there, or ends in the middle", async () => {
    const { server, reader } = await connected();
    server.answers.set("leader", (_request, response: ServerResponse) => {
      response.writeHead(200, { "content-length": "100" });
      response.write("{");
      setTimeout(() => response.destroy(), 10);
      return "stall";
    });
    expect((await failureOf(reader().read(LEADER))).message).toEndWith("Check Host, Port and the network path.");
    await server.close();
    const { kind, message } = await failureOf(reader().read(LEADER));
    expect(kind).toBe("connection");
    expect(message).toEndWith("Check Host, Port and the network path.");
  });
});

test("a refusal of the egress service leaves as it is", () => {
  const refusal = new Error("not this address");
  const options = readConnectionOptions({ connection: { host: "127.0.0.1", port: 1 } });
  let thrown: unknown;
  try {
    createClient(options, throwingEgress(refusal));
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBe(refusal);
});
