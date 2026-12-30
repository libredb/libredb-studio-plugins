/**
 * What a session holds of the org's objects, and what it asks for: a composite for up to 25 descriptions, one after
 * another, and none where the org's count shows that each is a call. By the pages on Describe Global, on composites and
 * on the limit header.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Client } from "../../src/client";
import { type CallSends, createDescribes, type Describes } from "../../src/describes";
import { bounds, clientAt, failureOf } from "../helpers/client";
import { type FakeSalesforce, fakeSalesforce, type SalesforceOptions } from "../helpers/fake-salesforce";
import { describing, field, listed, named, orgOf } from "../helpers/org";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((each) => each.close()));
});

interface Session {
  readonly server: FakeSalesforce;
  readonly client: Client;
  readonly describes: Describes;
  readonly sends: CallSends;
  /** Moves the session's clock on. */
  later(minutes: number): void;
}

async function session(options: SalesforceOptions): Promise<Session> {
  const server = await fakeSalesforce(options);
  const client = clientAt(server.port);
  let offset = 0;
  const describes = createDescribes({ askList: client.send, usage: client.usage, now: () => Date.now() + offset });
  open.push(describes, client, server);
  const sends: CallSends = {
    send: (request) => client.send(request, bounds()),
    sendInParts: (request) => client.sendInParts(request, bounds()),
    signal: new AbortController().signal,
  };
  return { server, client, describes, sends, later: (minutes) => (offset += minutes * 60_000) };
}

const composites = ({ requests }: FakeSalesforce): string[][] =>
  requests
    .filter(({ operation }) => operation === "describeMany")
    .map(({ body }) =>
      (JSON.parse(body) as { compositeRequest: { url: string }[] }).compositeRequest.map(
        ({ url }) => url.split("/").at(-3) as string,
      ),
    );
const minute = 1;

test("callers of the list at once share one request, and later ones what it answered", async () => {
  const { describes, sends, server } = await session({ ...orgOf(["B", "A"]), latencyMs: 10 });
  const lists = await Promise.all([1, 2, 3, 4].map(() => describes.list(sends.signal)));
  expect(lists[3]?.map(({ name }) => name)).toEqual(["A", "B"]);
  await describes.list(sends.signal);
  expect(server.count("objects")).toBe(1);
});

test("a caller who gives up on the list fails alone", async () => {
  const { describes, sends, server } = await session({ ...orgOf(["A"]), latencyMs: 20 });
  const leaving = new AbortController();
  const left = failureOf(describes.list(leaving.signal));
  const stayed = describes.list(sends.signal);
  leaving.abort();
  expect((await left).kind).toBe("cancelled");
  expect(await stayed).toHaveLength(1);
  expect(server.count("objects")).toBe(1);
});

describe("after 15 minutes", () => {
  const LAST_MODIFIED = "Tue, 29 Dec 2026 10:00:00 GMT";

  test("the list is asked for with its date, and an unchanged one keeps the descriptions as well", async () => {
    const { describes, sends, server, later } = await session({
      ...orgOf(["A"]),
      lastModified: LAST_MODIFIED,
      unchanged: () => true,
    });
    await describes.many("standard", undefined, sends);
    later(14 * minute);
    await describes.list(sends.signal);
    expect(server.asked()).toEqual(["token", "objects", "describeMany"]);
    for (const round of [1, 2]) {
      later(16 * minute);
      // oxlint-disable-next-line no-await-in-loop -- one round after another.
      expect((await describes.many("standard", undefined, sends)).described).toHaveLength(1);
      expect(server.count("objects")).toBe(1 + round);
    }
    expect(server.requests.at(-1)?.headers["if-modified-since"]).toBe(LAST_MODIFIED);
    expect(server.count("describeMany")).toBe(1);
    await describes.one("A", sends);
    expect(server.count("describe")).toBe(0);
  });

  test("a new list lets go of every description", async () => {
    const org = orgOf(["A"]);
    const { describes, sends, server, later } = await session({ ...org, lastModified: LAST_MODIFIED });
    await describes.one("A", sends);
    org.describes.A = describing("A", { fields: [field("New__c", "int")] });
    await describes.list(sends.signal);
    later(16 * minute);
    await describes.list(sends.signal);
    expect((await describes.one("A", sends)).columns.map(({ name }) => name)).toEqual(["New__c"]);
    expect(server.count("describe")).toBe(2);
  });

  test("a list without a date of its own is asked for with the answer's, a minute back", async () => {
    const { describes, sends, server, later } = await session({
      objects: [listed("A")],
      interrupt: ({ operation }) =>
        operation === "objects"
          ? { headers: { date: "Tue, 29 Dec 2026 10:00:00 GMT" }, body: { sobjects: [listed("A")] } }
          : undefined,
    });
    await describes.list(sends.signal);
    later(16 * minute);
    await describes.list(sends.signal);
    expect(server.requests.at(-1)?.headers["if-modified-since"]).toBe("Tue, 29 Dec 2026 09:59:00 GMT");
  });

  test("a description is read again where the list was not", async () => {
    const { describes, sends, server, later } = await session(orgOf(["A"]));
    await describes.list(sends.signal);
    await describes.one("A", sends);
    await describes.one("A", sends);
    expect(server.count("describe")).toBe(1);
    later(16 * minute);
    await describes.one("A", sends);
    expect(server.asked()).toEqual(["token", "objects", "describe", "describe"]);
  });
});

test("a description that was read ahead counts from its own reading too", async () => {
  const { describes, sends, server, later } = await session(orgOf(["A"]));
  await describes.list(sends.signal);
  later(14 * minute);
  await describes.many("standard", undefined, sends);
  later(4 * minute);
  await describes.one("A", sends);
  expect(server.asked()).toEqual(["token", "objects", "describeMany"]);
});

test("each description that is held counts its 15 minutes from its own reading, whatever became of the list", async () => {
  const { describes, sends, server, later } = await session(orgOf(["A", "B"]));
  const opened = async (name: string) => {
    await describes.one(name, sends);
    return server.count("describe");
  };
  await describes.list(sends.signal);
  expect(await opened("A")).toBe(1);
  later(16 * minute);
  expect([await opened("A"), await opened("A"), await opened("A")]).toEqual([2, 2, 2]);
  later(10 * minute);
  expect([await opened("B"), await opened("A")]).toEqual([3, 3]);
  later(6 * minute);
  expect([await opened("B"), await opened("A")]).toEqual([3, 4]);
  expect(server.count("objects")).toBe(1);
});

describe("the descriptions read ahead", () => {
  test("of 26 objects take two composites, one after the other", async () => {
    const names = named(26);
    const { describes, sends, server } = await session({ ...orgOf(names), latencyMs: 5 });
    const { described, reason } = await describes.many("standard", undefined, sends);
    expect(described.map(([name]) => name)).toEqual([...names]);
    expect(reason).toBeUndefined();
    expect(composites(server)).toEqual([names.slice(0, 25), names.slice(25)]);
  });

  test("are 75 standard objects, 100 custom ones, 25 settings and none of history", async () => {
    const [standard, custom, setting] = [named(80), named(120, "__c"), named(30, "__mdt")];
    const { describes, sends, server } = await session({
      objects: [
        ...[...standard, ...custom, ...setting].map((name) => listed(name)),
        ...named(3, "__History").map((name) => listed(name, { associateEntityType: "History" })),
      ],
      describes: orgOf([...standard, ...custom, ...setting]).describes,
    });
    const numbers = await Promise.all(
      (["standard", "custom", "setting", "related"] as const).map(async (kind) => {
        const { described, reason } = await describes.many(kind, undefined, sends);
        return { kind, number: described.length, reason };
      }),
    );
    const spared = (counts: string) =>
      `Columns were read for ${counts} objects, to spare the org's API calls. Opening an object reads its own.`;
    expect(numbers).toEqual([
      { kind: "standard", number: 75, reason: spared("75 of 80") },
      { kind: "custom", number: 100, reason: spared("100 of 120") },
      { kind: "setting", number: 25, reason: spared("25 of 30") },
      { kind: "related", number: 0, reason: spared("0 of 3") },
    ]);
    expect({ composites: server.count("describeMany"), calls: server.calls() }).toEqual({ composites: 8, calls: 9 });
  });

  test("are first the ones that are held, then the ones people use, then the others by name", async () => {
    const names = named(100);
    const { describes, sends, server } = await session({
      objects: names.map((name, at) => listed(name, { mruEnabled: at >= 90 })),
      describes: orgOf(names).describes,
    });
    await describes.one("Made_00050", sends);
    await describes.list(sends.signal);
    // The list is newer than the description, so nothing is held any more.
    await describes.one("Made_00050", sends);
    const { described } = await describes.many("standard", undefined, sends);
    expect(described).toHaveLength(75);
    const read = composites(server).flat();
    expect(read).toEqual([...names.slice(90), ...names.slice(0, 50), ...names.slice(51, 65)]);
  });

  test("are no more than the limit of the request", async () => {
    const { describes, sends, server } = await session(orgOf(named(80)));
    expect((await describes.many("standard", 10, sends)).described).toHaveLength(10);
    expect((await describes.many("standard", 10, sends)).described).toHaveLength(10);
    expect(composites(server).map(({ length }) => length)).toEqual([10]);
  });

  test("are told apart by their reference, whatever place they stand at", async () => {
    const parts = ["A", "B", "C"].map((name, at) => ({
      body: describing(name, { fields: [field(`of_${name}`, "int")] }),
      httpStatusCode: 200,
      referenceId: `r${at}`,
    }));
    const { describes, sends } = await session({
      ...orgOf(["A", "B", "C"]),
      interrupt: ({ operation }) =>
        operation === "describeMany" ? { body: { compositeResponse: parts.toReversed() } } : undefined,
    });
    const { described } = await describes.many("standard", undefined, sends);
    expect(described.map(([name, { columns }]) => [name, columns[0]?.name])).toEqual([
      ["A", "of_A"],
      ["B", "of_B"],
      ["C", "of_C"],
    ]);
  });

  test("leave out an object Salesforce does not describe, and say so", async () => {
    const org = orgOf(["A", "B"]);
    delete org.describes.B;
    const { describes, sends } = await session(org);
    const { described, reason } = await describes.many("standard", undefined, sends);
    expect(described.map(([name]) => name)).toEqual(["A"]);
    expect(reason).toBe("Columns were read for 1 of 2 objects. Salesforce did not describe the others.");
  });

  test.each<[string, unknown]>([
    [
      "a reference twice",
      { compositeResponse: [0, 0].map(() => ({ body: describing("A"), httpStatusCode: 200, referenceId: "r0" })) },
    ],
    [
      "a reference nobody gave",
      { compositeResponse: [{ body: describing("A"), httpStatusCode: 200, referenceId: "r7" }] },
    ],
    ["no reference", { compositeResponse: [{ body: describing("A"), httpStatusCode: 200 }] }],
    ["no list", { x: 1 }],
    ["a text that is none", '{"compositeResponse":[{'],
    ["a body that is a list", { compositeResponse: [{ body: [], httpStatusCode: 200, referenceId: "r0" }] }],
  ])("are refused where the answer has %s", async (_what, body) => {
    const { describes, sends } = await session({
      ...orgOf(["A", "B"]),
      interrupt: ({ operation }) => (operation === "describeMany" ? { body } : undefined),
    });
    expect((await failureOf(describes.many("standard", undefined, sends))).message).toBe(
      "The address did not answer as the Salesforce API does.",
    );
    // One that failed does not hold up the next.
    expect((await describes.many("related", undefined, sends)).described).toEqual([]);
  });

  test("leave out a composite with a description of more than 8 MiB, and read the next one", async () => {
    const names = named(30);
    const org = orgOf(names);
    org.describes[names[3] as string] = describing("x", { label: "x".repeat(9 * 1_048_576) });
    const { describes, sends } = await session(org);
    let closed = 0;
    const sendInParts: CallSends["sendInParts"] = async (request) => {
      const answer = await sends.sendInParts(request);
      return {
        ...answer,
        close() {
          closed += 1;
          answer.close();
        },
      };
    };
    const { described, reason } = await describes.many("standard", undefined, { ...sends, sendInParts });
    // The rest of the one that was too large is not waited for.
    expect(closed).toBe(2);
    expect(described.map(([name]) => name)).toEqual([...names.slice(0, 3), ...names.slice(25)]);
    expect(reason).toContain("larger than this package reads at once");
  });
});

describe("whether a composite is one call is read from the org's own count", () => {
  const COUNTED =
    "This org seems to count each description as an API call of its own, so no more are read ahead. Opening an object reads its own.";
  const org = () => orgOf([...named(80), ...named(120, "__c")]);

  test("where it counts one, all are sent", async () => {
    const { describes, sends, server } = await session({ ...org(), compositeCounts: "one" });
    await Promise.all([describes.many("standard", undefined, sends), describes.many("custom", undefined, sends)]);
    expect(server.count("describeMany")).toBe(7);
  });

  test("where it counts each part, the first composite is the last of the session, for all kinds", async () => {
    const { describes, sends, server, later } = await session({ ...org(), compositeCounts: "each" });
    const [standard, custom] = await Promise.all([
      describes.many("standard", undefined, sends),
      describes.many("custom", undefined, sends),
    ]);
    expect({ standard: standard.described.length, custom: custom.described.length }).toEqual({
      standard: 25,
      custom: 0,
    });
    expect([standard.reason, custom.reason]).toEqual([COUNTED, COUNTED]);
    later(16 * minute);
    expect((await describes.many("custom", undefined, sends)).reason).toBe(COUNTED);
    expect(server.count("describeMany")).toBe(1);
    // An object somebody opens is read all the same.
    expect((await describes.one("Made_00099__c", sends)).columns).toHaveLength(2);
  });

  test("where no answer has the count, all are sent", async () => {
    const { describes, sends, server } = await session({ ...org(), limitHeader: () => null, compositeCounts: "each" });
    await describes.many("standard", undefined, sends);
    expect(server.count("describeMany")).toBe(3);
  });

  test("where another client's calls make it jump, no more are sent either", async () => {
    let jump = (): void => undefined;
    const { describes, sends, server } = await session({
      ...org(),
      interrupt: ({ operation }, nth) => {
        if (operation === "describeMany" && nth === 2) jump();
        return undefined;
      },
    });
    jump = () => server.others(24);
    const { described, reason } = await describes.many("standard", undefined, sends);
    expect({ described: described.length, reason, sent: server.count("describeMany") }).toEqual({
      described: 50,
      reason: COUNTED,
      sent: 2,
    });
  });

  test("a composite of one description says nothing of it", async () => {
    const { describes, sends, server } = await session({
      objects: [...orgOf(named(1)).objects, ...orgOf(named(30, "__c")).objects],
      describes: orgOf([...named(1), ...named(30, "__c")]).describes,
    });
    await describes.many("standard", undefined, sends);
    await describes.many("custom", undefined, sends);
    expect(composites(server).map(({ length }) => length)).toEqual([1, 25, 5]);
  });

  test("where a few calls of others come between, all are sent", async () => {
    let jump = (): void => undefined;
    const { describes, sends, server } = await session({
      ...org(),
      interrupt: ({ operation }) => {
        if (operation === "describeMany") jump();
        return undefined;
      },
    });
    jump = () => server.others(23);
    await describes.many("standard", undefined, sends);
    expect(server.count("describeMany")).toBe(3);
  });
});

test("past 90% of the org's calls nothing is read ahead, and what is held is answered", async () => {
  const { describes, sends, server } = await session({ ...orgOf(named(80)), used: 100, allowed: 1_000 });
  await describes.list(sends.signal);
  await describes.one("Made_00007", sends);
  server.others(800);
  await describes.one("Made_00008", sends);
  const { described, reason } = await describes.many("standard", undefined, sends);
  expect(described.map(([name]) => name)).toEqual(["Made_00007", "Made_00008"]);
  expect(reason).toBe(
    "Columns are not read while the org has used more than 90% of its API calls. Opening an object reads its own.",
  );
  expect(server.count("describeMany")).toBe(0);
});

test("600 descriptions are held and 16 MiB of them, the oldest let go first", async () => {
  const names = named(601);
  const { describes, sends, server } = await session(orgOf(names));
  await describes.list(sends.signal);
  // oxlint-disable-next-line no-await-in-loop -- in their order, since the oldest is the one that goes.
  for (const name of names) await describes.one(name, sends);
  await describes.one(names[600] as string, sends);
  await describes.one(names[1] as string, sends);
  expect(server.count("describe")).toBe(601);
  await describes.one(names[0] as string, sends);
  expect(server.count("describe")).toBe(602);

  const large = named(4);
  const label = "x".repeat(3 * 1_048_576);
  const second = await session({
    objects: large.map((name) => listed(name)),
    describes: Object.fromEntries(large.map((name) => [name, describing(name, { label })])),
  });
  await second.describes.list(second.sends.signal);
  // oxlint-disable-next-line no-await-in-loop -- the same.
  for (const name of [...large, large[0] as string]) await second.describes.one(name, second.sends);
  expect(second.server.count("describe")).toBe(5);
});
