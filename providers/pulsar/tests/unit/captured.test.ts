/** Every call Studio makes, answered as each release answered it, which must come to the same on all of them. */
import { describe, expect, test } from "bun:test";
import { answerOf, CAPTURED_VERSIONS, captured, everyCall, keyOf, REQUESTS } from "../helpers/captured";
import { fakePulsar } from "../helpers/pulsar-server";
import { callContext, openContext, served } from "../helpers/served";

type Told = Record<string, Record<string, unknown>>;

async function told(version: string): Promise<Told> {
  const answers = captured(version);
  const server = await fakePulsar({
    every: (request) => {
      const known = answers[keyOf(request)];
      if (known === undefined) throw new Error(`nothing was captured for ${keyOf(request)}`);
      return answerOf(known);
    },
  });
  const provider = served();
  const { handle } = await provider.open(openContext(server.port));
  try {
    return (await everyCall(provider, handle)) as Told;
  } finally {
    await provider.close(handle, callContext());
    await server.close();
  }
}

const rowsOf = (of: Told, name: string) => of[name]?.rows as Record<string, unknown>[];
const column = (of: Told, name: string, column_: string) => rowsOf(of, name).map((row) => row[column_]);
const range = (before: string, from: number, to: number, behind = "") =>
  Array.from({ length: to - from + 1 }, (_, at) => `${before}${from + at}${behind}`);

describe.each(CAPTURED_VERSIONS)("Pulsar %s", (version) => {
  test("answers every call, and what cannot be read in words", async () => {
    const calls = await told(version);
    const texts = Object.entries(calls).filter(([, answer]) => typeof answer === "string");
    expect(texts.map(([name]) => name)).toEqual(["no partition", "no topic"]);
    expect(String(calls["no partition"])).toStartWith("This topic has 3 partitions. Give partition from 0 to 2.");
    expect(String(calls["no topic"])).toStartWith("The topic does not exist");
    expect(calls.check).toEqual({ cautions: [] });
    expect(calls.overview?.overview).toMatchObject({ version });
    const listed = calls.topics as unknown as { readonly objects: readonly { readonly name: string }[] };
    const topics = listed.objects.map(({ name }) => name);
    expect(topics).toContain("a%2Fb");
    expect(topics.filter((name) => name.includes("-partition-"))).toEqual([]);
  });

  test("answers each request of the editor with its rows", async () => {
    const calls = await told(version);
    expect(column(calls, "plain", "value")).toEqual(range('{"n":', 0, 19, "}"));
    expect(column(calls, "last", "value")).toEqual(range('{"n":', 17, 19, "}"));
    expect(column(calls, "from a time", "value")).toEqual(range('{"n":', 0, 1, "}"));
    expect(column(calls, "batch", "value")).toEqual(["one", null, "", "bytes key", "event", "prop"]);
    expect(column(calls, "last of a batch", "value")).toEqual(["event", "prop"]);
    expect(column(calls, "encrypted", "state")).toEqual(["encrypted"]);
    // The oldest release fails on each chunk of a compressed message, and answers for the others.
    const isRead = version !== "4.0.15";
    expect(column(calls, "chunked and compressed", "state")).toEqual([
      null,
      ...range("chunk ", 1, 4, " of 4, 3500 bytes in all").map((state) =>
        isRead ? state : "not answered by the server",
      ),
      null,
    ]);
    const chunks = column(calls, "chunked and compressed", "value").slice(1, -1);
    expect(chunks.join("")).toHaveLength(isRead ? 3_500 : 0);
    expect(column(calls, "transactions", "state")).toEqual([
      null,
      null,
      "transaction aborted",
      "transaction open",
      null,
    ]);
    expect(column(calls, "a partition", "partition")).toEqual(Array.from({ length: 10 }, () => 1));
    expect(column(calls, "subscriptions", "name")).toEqual(["audit/ş %2F", "billing"]);
    expect(Object.keys(REQUESTS).filter((name) => !(name in calls))).toEqual([]);
  });
});

test("the releases answer the editor alike but for places and times", async () => {
  const [one, ...others] = await Promise.all(CAPTURED_VERSIONS.map(told));
  const placeless = (calls: Told | undefined) =>
    Object.keys(REQUESTS)
      .filter((name) => name !== "no topic" && name !== "chunked and compressed")
      .map((name) =>
        JSON.stringify(calls?.[name])
          ?.replaceAll(/"\d{4}-\d\d-\d\dT[^"]*"/g, '"a time"')
          .replaceAll(/"id":"\d+:/g, '"id":"a ledger:')
          // Each release holds a message encrypted with a key of its own.
          .replaceAll(/"value":"[A-Za-z0-9+/]{86}=="/g, '"value":"encrypted"'),
      );
  for (const other of others) expect(placeless(other)).toEqual(placeless(one));
});
