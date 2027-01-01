/** The tree of an account, what it says of a table, and the Source tab of a container, a queue and a blob. */
import { describe, expect, test } from "bun:test";
import { checkSourceAnswer, checkTreeAnswer } from "@libredb/provider-sdk/calls";
import { withinTotal } from "../../src/answer-total";
import { AzureError } from "../../src/errors";
import { countKinds, describeAll, describeOne, listKind, readSource } from "../../src/objects";
import { answerOf, listOf, refusal, sending, tablesOf } from "../helpers/answers";
import { bodyOf, type CaptureName, CAPTURES } from "../helpers/captures";

const captured = (name: CaptureName) => () => {
  const capture = CAPTURES[name];
  return {
    ...answerOf(capture.body ?? "", capture.headers),
    bytes: bodyOf(capture),
  };
};
const ACCOUNT = {
  containers: captured("containers"),
  tables: captured("tables"),
  queues: captured("queues"),
};
const upTo = (count: number) => Array.from({ length: count }, (_, at) => at);

describe("the tree", () => {
  test("counts and lists each kind by a service of its own", async () => {
    const { send, sent } = sending(ACCOUNT);
    const counts = await countKinds(send);
    expect(counts).toEqual({
      container: { count: expect.any(Number) },
      table: { count: 4 },
      queue: { count: 3 },
    });
    expect(sent).toEqual([
      { row: "containers", count: 5_000 },
      { row: "tables", count: 1_000 },
      { row: "queues", count: 5_000 },
    ]);
    expect(await listKind(send, "queue")).toEqual(
      ["empty-queue", "jobs", "poison"].map((name) => ({ path: [name], name, kind: "queue" })),
    );
    expect((await listKind(send, "container")).slice(0, 2).map(({ name }) => name)).toEqual(["$root", "$web"]);
    expect((await listKind(send, "table")).map(({ name }) => name)).toEqual([
      "emptytable",
      "orders",
      "sparse",
      "types",
    ]);
  });

  test("goes on to the end of a list, an empty answer included", async () => {
    const pages = [tablesOf(["a"], "1"), tablesOf([], "2"), tablesOf(["b"])];
    const { send, sent } = sending({ tables: () => pages.shift()! });
    expect((await listKind(send, "table")).map(({ name }) => name)).toEqual(["a", "b"]);
    expect(sent.slice(1)).toEqual([
      { row: "tables", count: 1_000, next: "1" },
      { row: "tables", count: 1_000, next: "2" },
    ]);
  });

  test("shows 10,000 names, and says that there are more", async () => {
    const service = (count: number) =>
      sending({
        ...ACCOUNT,
        queues: ({ marker = "0" }) => {
          const start = Number(marker);
          const names = upTo(Math.min(5_000, count - start)).map((at) => `q${start + at}`);
          return answerOf(listOf("Queues", names, start + 5_000 < count ? String(start + 5_000) : ""));
        },
      });
    expect((await countKinds(service(10_000).send)).queue).toEqual({ count: 10_000 });
    const more = service(20_000);
    expect((await countKinds(more.send)).queue).toEqual({
      count: 10_000,
      sampledFrom: "the first 10,000, the most the tree shows",
    });
    expect(more.sent.filter(({ row }) => row === "queues")).toHaveLength(3);
    expect(await listKind(service(10_001).send, "queue")).toHaveLength(10_000);
  });

  test("ends a list that does not come to an end", async () => {
    await expect(listKind(sending({ tables: () => tablesOf(["a"], "same") }).send, "table")).rejects.toThrow(
      "The list of tables did not come to an end, so it was stopped.",
    );
    let asked = 0;
    const endless = sending({ tables: () => tablesOf([], String((asked += 1))) });
    await expect(listKind(endless.send, "table")).rejects.toThrow("did not come to an end");
    expect(endless.sent).toHaveLength(100);
  });

  test("names a thing once that a list names twice", async () => {
    const { send } = sending({ containers: () => answerOf(listOf("Containers", ["a", "b", "a"])) });
    expect((await listKind(send, "container")).map(({ name }) => name)).toEqual(["a", "b"]);
  });

  test("tells a service that refused or does not answer, and keeps the others", async () => {
    const counts = await countKinds(
      sending({
        ...ACCOUNT,
        tables: () => refusal(403, "permission", "Not for tables."),
        queues: () => new AzureError("connection", "Nobody there."),
      }).send,
    );
    expect(counts).toMatchObject({
      table: { unavailable: "Not for tables." },
      queue: { unavailable: "Nobody there." },
    });
    expect(counts.container).toHaveProperty("count");
  });

  test("fails where none answers, and where a call was ended", async () => {
    const no = () => refusal(403, "permission");
    await expect(countKinds(sending({ containers: no, tables: no, queues: no }).send)).rejects.toThrow("No.");
    const ended = sending({ ...ACCOUNT, tables: () => new AzureError("cancelled", "Stopped.") });
    await expect(countKinds(ended.send)).rejects.toThrow("Stopped.");
  });

  test("of a connection to one resource is that one, and nothing is sent", async () => {
    const { send, sent } = sending({});
    const only = { kind: "table", name: "orders" } as const;
    const unavailable = "This connection reads tables/orders alone.";
    expect(await countKinds(send, only)).toEqual({
      container: { unavailable },
      table: { count: 1 },
      queue: { unavailable },
    });
    expect(await listKind(send, "table", only)).toEqual([{ path: ["orders"], name: "orders", kind: "table" }]);
    await expect(listKind(send, "queue", only)).rejects.toThrow(unavailable);
    expect((await describeAll(send, "table", undefined, only)).details).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  test("lists no blobs, and none of another kind", async () => {
    await expect(listKind(sending({}).send, "blob")).rejects.toThrow("The tree lists containers, tables and queues.");
  });
});

describe("a table", () => {
  const column = (name: string, type: string) => ({
    name,
    type,
    nullable: true,
    isPrimary: false,
    provenance: "sampled",
  });
  const three = [
    { name: "PartitionKey", type: "string", nullable: false, isPrimary: true },
    { name: "RowKey", type: "string", nullable: false, isPrimary: true },
    { name: "Timestamp", type: "datetime", nullable: false, isPrimary: false },
  ];

  test("has the three properties of every entity, and those its first entities have", async () => {
    const { send, sent } = sending({ entities: captured("entities") });
    const detail = await describeOne(send, "table", ["types"]);
    expect(sent).toEqual([{ row: "entities", table: "types", count: 100 }]);
    expect(detail.columns.slice(0, 5)).toEqual([
      ...three,
      column("s", "number | string"),
      column("b", "boolean"),
    ] as never);
    expect(detail.columns.at(-1)).toEqual(column("@x", "string") as never);
    const request = { action: "describe", path: ["types"], kind: "table" } as const;
    expect(checkTreeAnswer(request, { detail })).toMatchObject({ kind: "read" });
  });

  test("that is empty has the three, after three requests where its answers go on", async () => {
    const empty = sending({ entities: () => answerOf('{"value":[]}') });
    expect((await describeOne(empty.send, "table", ["orders"])).columns).toEqual(three);
    expect(empty.sent).toHaveLength(1);
    const more = { "x-ms-continuation-nextpartitionkey": "p" };
    const long = sending({ entities: () => answerOf('{"value":[]}', more) });
    expect((await describeOne(long.send, "table", ["orders"])).columns).toEqual(three);
    expect(long.sent).toHaveLength(3);
    expect(long.sent[1]).toMatchObject({ next: { partition: "p", row: undefined } });
  });

  test("is described with the others by the three alone, by one request for all", async () => {
    const { send, sent } = sending({ tables: captured("tables") });
    const batch = await describeAll(send, "table", 2);
    expect(batch).toEqual({
      details: ["emptytable", "orders"].map((name) => ({ path: [name], columns: three, indexes: [], foreignKeys: [] })),
      truncated: { limit: 2, reason: "The first 2 tables are described." },
    });
    expect(sent).toHaveLength(1);
    expect(await describeAll(send, "queue")).toEqual({ details: [] });
  });

  test("is the only kind with columns", async () => {
    expect((await describeOne(sending({}).send, "container", ["a"])).columns).toEqual([]);
    await expect(readSource(sending({}).send, "table", ["orders"])).rejects.toThrow("A table has no source.");
  });
});

describe("the Source tab", () => {
  async function partsOf(answers: Parameters<typeof sending>[0], kind: string, name: string) {
    const { send } = sending(answers);
    const source = await readSource(send, kind, [name]);
    expect(checkSourceAnswer({ path: [name], kind }, source)).toMatchObject({ kind: "read" });
    return source.parts;
  }
  const json = (part: unknown) => JSON.parse((part as { text: string }).text);

  test("of a container is its properties and its metadata", async () => {
    const [properties, metadata] = await partsOf({ container: captured("container") }, "container", "trial");
    expect(json(properties)).toEqual({
      name: "trial",
      public_access: "none",
      modified: expect.stringMatching(/Z$/),
      etag: expect.stringMatching(/^"0x/),
      lease_state: "available",
      lease_status: "unlocked",
      immutability_policy: false,
      legal_hold: false,
    });
    expect(json(metadata)).toEqual({ owner: "data-team" });
    const open = await partsOf({ container: captured("container of the public") }, "container", "open");
    expect(json(open[0]).public_access).not.toBe("none");
  });

  test("of a queue is its name, about how many messages it holds, and its metadata", async () => {
    const [properties, metadata] = await partsOf({ queue: captured("queue") }, "queue", "jobs");
    expect(json(properties)).toEqual({ name: "jobs", approximate_messages: 7 });
    expect(json(metadata)).toEqual({ team: "ops" });
  });

  test("of a blob is its properties, its metadata and its beginning", async () => {
    const answers = { blob: captured("blob"), bytes: () => answerOf("a,b\n1,2\n") };
    const [properties, metadata, preview] = await partsOf(answers, "blob", "trial/a/1.csv");
    expect(json(properties)).toMatchObject({
      name: "a/1.csv",
      size: 17,
      content_type: "text/csv",
      tier: "Hot",
      tier_inferred: true,
      encrypted: true,
    });
    expect(json(metadata)).toEqual({ source: "ledger" });
    expect(preview).toMatchObject({ label: "Preview", text: "a,b\n1,2\n" });
  });

  test("says what has no metadata, and where it is longer than is read", async () => {
    const [, none] = await partsOf({ queue: () => answerOf() }, "queue", "jobs");
    expect(none).toEqual({ id: "metadata", label: "Metadata", unavailable: "It has no metadata.", statement: true });
    const reason = "The metadata is longer than Studio reads here, so a part of it is cut or missing.";
    const [, cut] = await partsOf({ queue: () => answerOf("", { "x-ms-meta-a": "1" }, true) }, "queue", "jobs");
    expect(cut).toMatchObject({ text: '{\n  "a": "1"\n}', truncated: { limit: 1_024, reason } });
    const [, missing] = await partsOf({ queue: () => answerOf("", {}, true) }, "queue", "jobs");
    expect(missing).toEqual({ id: "metadata", label: "Metadata", unavailable: reason });
  });

  test("says what this sign-in may not read, and fails where the thing is not there", async () => {
    expect(await partsOf({ container: () => refusal(403, "permission") }, "container", "trial")).toEqual([
      { id: "properties", label: "Properties", unavailable: "No." },
    ]);
    const gone = sending({ blob: () => refusal(404, "query", "Not there.") });
    await expect(readSource(gone.send, "blob", ["trial/a"])).rejects.toThrow("Not there.");
  });

  test.each([[[]], [["a", "b"]], [["trial"]], [["trial/"]]])("%j names no blob", async (path) => {
    await expect(readSource(sending({}).send, "blob", path)).rejects.toMatchObject({ kind: "refused-before-send" });
  });
});

test("the answers of one call are bounded together", async () => {
  const send = withinTotal(sending({ queues: () => answerOf(Buffer.alloc(16 * 1_048_576)) }).send);
  for (let call = 0; call < 4; call += 1) {
    // oxlint-disable-next-line no-await-in-loop -- their sum is what is held to.
    await send({ row: "queues", count: 1 });
  }
  await expect(send({ row: "queues", count: 1 })).rejects.toThrow(
    "The answers to this call are larger than 64 MiB together, the most one call may take.",
  );
});
