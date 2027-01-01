/** The tree: the streams this sign-in may read, and what is known of the messages of one. */
import { describe, expect, test } from "bun:test";
import { countStreams, describeAll, describeOne, treeStreams } from "../../src/objects";
import { refused, scripted } from "../helpers/scripted";

const ids = (count: number) => Array.from({ length: count }, (_, at) => at.toString(16).padStart(24, "0"));
const streams = (...of: readonly (readonly [id: string, title: unknown, disabled?: boolean])[]) => ({
  total: of.length,
  streams: of.map(([id, title, disabled = false]) => ({ id, title, disabled })),
});
const [A, B, C, D] = ids(4) as [string, string, string, string];

describe("the streams", () => {
  test("are the objects, by title", async () => {
    const { send, requests } = scripted({
      streams: streams([A, "\u{1f600}"], [B, "shop"], [C, "Bank", true], [D, "\uff5e"]),
    });
    expect(await treeStreams(send)).toEqual([
      { path: [C], name: "Bank", kind: "stream", status: "paused" },
      { path: [B], name: "shop", kind: "stream" },
      { path: [D], name: "\uff5e", kind: "stream" },
      { path: [A], name: "\u{1f600}", kind: "stream" },
    ]);
    expect(await countStreams(send)).toEqual({ stream: { count: 4 } });
    expect(requests).toEqual([{ route: "streams" }, { route: "streams" }]);
  });

  test("of one title are told apart by the end of their id", async () => {
    const { send } = scripted({ streams: streams([A, "shop"], [B, "shop"], [C, "other"]) });
    expect((await treeStreams(send)).map(({ name }) => name)).toEqual(["other", "shop (000000)", "shop (000001)"]);
  });

  test("have titles that are bounded and show what is drawn as nothing", async () => {
    const { send } = scripted({ streams: streams([A, "a\u202eb"], [B, "x".repeat(900)]) });
    expect((await treeStreams(send)).map(({ name }) => name)).toEqual(["a\\u202eb", `${"x".repeat(200)}...`]);
  });

  test("are none for a sign-in that may read none, and at most 10,000", async () => {
    expect(await treeStreams(scripted({ streams: streams() }).send)).toEqual([]);
    const all = (count: number) => scripted({ streams: streams(...ids(count).map((id) => [id, id] as const)) });
    expect(await treeStreams(all(10_000).send)).toHaveLength(10_000);
    await expect(treeStreams(all(10_001).send)).rejects.toMatchObject({
      kind: "byte-budget-refusal",
      message: "This sign-in may read more than 10,000 streams, more than the tree lists.",
    });
  });

  test("of another form are none of Graylog's", async () => {
    for (const answer of [{}, [], { streams: [{ id: "x", title: "a" }] }, streams([A, 5]), { streams: [5] }]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer at a time, so a failure names it.
      await expect(treeStreams(scripted({ streams: answer }).send)).rejects.toThrow("not one of Graylog");
    }
  });
});

const field = (name: string, type: string) => ({
  name,
  type: { type, properties: ["enumerable"], index_names: [] },
});
const column = (name: string, type: string, nullable = true) => ({ name, type, nullable, isPrimary: false });

describe("the columns of a stream", () => {
  test("are those of a result over its messages", async () => {
    const fields = [
      field("timestamp", "date"),
      field("message", "string"),
      field("took_ms", "long"),
      field("gl2_message_id", "string"),
      field("app", "string"),
      field("zip", "compound(long,string)"),
      field("line", "string"),
      field("__proto__", "string"),
      field("odd", "<b>"),
    ];
    const { send, requests } = scripted({ fields });
    expect(await describeOne(send, [A])).toEqual({
      path: [A],
      columns: [
        column("time", "date", false),
        column("line", "string"),
        column("__proto__", "string"),
        column("app", "string"),
        column("line (2)", "string"),
        column("odd", "unknown"),
        column("took_ms", "long"),
        column("zip", "mixed"),
        column("gl2_message_id", "string"),
      ],
      indexes: [],
      foreignKeys: [],
    });
    expect(requests).toEqual([{ route: "fields", body: { streams: [A] } }]);
  });

  test("of a path that is no stream are asked for by nobody", async () => {
    const { send, requests } = scripted({});
    for (const path of [["Shop"], [], [A, "x"]]) {
      // oxlint-disable-next-line no-await-in-loop -- one path at a time, so a failure names it.
      await expect((async () => describeOne(send, path))()).rejects.toMatchObject({ kind: "refused-before-send" });
    }
    expect(requests).toEqual([]);
  });

  test("of another form are none of Graylog's", async () => {
    for (const answer of [{}, undefined, [{ name: 5 }], [{ name: "a" }], [{ name: "a", type: { type: 5 } }]]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer at a time, so a failure names it.
      await expect(describeOne(scripted({ fields: answer }).send, [A])).rejects.toThrow("not one of Graylog");
    }
  });
});

describe("all streams described at once", () => {
  const all = (count: number) =>
    scripted({ streams: streams(...ids(count).map((id) => [id, id] as const)), fields: [field("app", "string")] });

  test("are asked for one behind the other, 50 or as many as were asked for, and say so", async () => {
    const { send, requests } = all(51);
    const { details, truncated } = await describeAll(send);
    expect(details.map(({ path }) => path)).toEqual(ids(50).map((id) => [id]));
    expect(details[2]?.columns.map(({ name }) => name)).toEqual(["time", "line", "app"]);
    expect(truncated).toEqual({ limit: 50, reason: "The first 50 by title are described." });
    expect(requests).toHaveLength(51);
    expect((await describeAll(all(50).send)).truncated).toBeUndefined();
    expect((await describeAll(all(51).send, 5)).details).toHaveLength(5);
    expect((await describeAll(all(60).send, 200)).details).toHaveLength(50);
  });

  test("fail where one does", async () => {
    const { send } = scripted({ streams: streams([A, "a"]), fields: refused(500, "fields") });
    await expect(describeAll(send)).rejects.toMatchObject({ kind: "database" });
  });
});
