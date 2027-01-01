/** The tree: stream fields as containers, their values as objects, and what is known of the lines of one. */
import { describe, expect, test } from "bun:test";
import { countValues, describeAll, describeOne, listFields, listValues } from "../../src/objects";
import type { ApiRequest } from "../../src/routes";
import { readServerTime } from "../../src/times";
import { listed, scripted } from "../helpers/scripted";

const DAY = BigInt(86_400_000_000_000);
const names = (count: number) => Array.from({ length: count }, (_, at) => `v${String(at).padStart(6, "0")}`);
const windowOf = ({ params }: ApiRequest) =>
  (readServerTime(params?.end ?? "") ?? BigInt(0)) - (readServerTime(params?.start ?? "") ?? BigInt(0));

describe("the stream fields", () => {
  test("are the containers, by code point, over the last day", async () => {
    const { send, requests } = scripted({ fields: listed("k8s.pod", "app", "\u{1f600}", "\uff5e", "_x") });
    expect((await listFields(send)).map(({ name }) => name)).toEqual(["_x", "app", "k8s.pod", "\uff5e", "\u{1f600}"]);
    expect((await listFields(send))[1]).toEqual({ path: ["app"], name: "app", level: 0 });
    expect(requests[0]).toMatchObject({ route: "fields", params: { query: "*" } });
    expect(windowOf(requests[0]!)).toBe(DAY);
    const end = readServerTime(requests[0]?.params?.end ?? "") ?? BigInt(0);
    expect(Number(end / BigInt(1_000_000)) - Date.now()).toBeLessThan(2);
  });

  test("are at most 10,000, and none for a tenant without a line", async () => {
    expect(await listFields(scripted({ fields: listed() }).send)).toEqual([]);
    expect(await listFields(scripted({ fields: listed(...names(10_000)) }).send)).toHaveLength(10_000);
    await expect(listFields(scripted({ fields: listed(...names(10_001)) }).send)).rejects.toMatchObject({
      kind: "byte-budget-refusal",
      message: "This tenant has more than 10,000 stream fields, more than the tree lists.",
    });
  });
});

describe("the values of a stream field", () => {
  test("are its objects with the number of their lines, without the empty one, which stands for none", async () => {
    const { send, requests } = scripted({ values: listed(["\u{1f600}", 3], ["\uff5e", 2], ["b", 7], "", 'q"\\\n') });
    expect(await listValues(send, ["a b"])).toEqual([
      { path: ["a b", "b"], name: "b", kind: "value", rowCount: 7 },
      { path: ["a b", 'q"\\\n'], name: 'q"\\\n', kind: "value", rowCount: 1 },
      { path: ["a b", "\uff5e"], name: "\uff5e", kind: "value", rowCount: 2 },
      { path: ["a b", "\u{1f600}"], name: "\u{1f600}", kind: "value", rowCount: 3 },
    ]);
    expect(requests[0]).toMatchObject({ route: "values", params: { query: "*", field: "a b", limit: "10001" } });
    expect(requests.map(windowOf)).toEqual([DAY]);
  });

  test("are counted, and above 10,000 the server chose those that are shown, and counts the lines of none", async () => {
    const exact = scripted({ values: listed(...names(10_000)) });
    expect(await countValues(exact.send, ["app"])).toEqual({ value: { count: 10_000 } });
    const values = listed(
      ...names(10_001)
        .reverse()
        .map((name) => [name, 0] as const),
    );
    const { send } = scripted({ values });
    expect(await countValues(send, ["app"])).toEqual({
      value: {
        count: 10_000,
        sampledFrom: "10,000 of more values, which the server chose; find the others with a query",
      },
    });
    const shown = await listValues(send, ["app"]);
    expect([shown.length, shown[0], shown.at(-1)?.name]).toEqual([
      10_000,
      { path: ["app", "v000000"], name: "v000000", kind: "value" },
      "v009999",
    ]);
  });

  test("of a path that is no stream field are asked for by nobody", async () => {
    const { send, requests } = scripted({ values: listed() });
    for (const container of [[], ["app", "x"]]) {
      // oxlint-disable-next-line no-await-in-loop -- one path at a time, so a failure names it.
      await expect(listValues(send, container)).rejects.toMatchObject({ kind: "refused-before-send" });
    }
    expect(requests).toEqual([]);
  });
});

const TIME = { name: "time", type: "timestamp", nullable: false, isPrimary: false };
const LINE = { name: "line", type: "string", nullable: false, isPrimary: false };
const sampled = (name: string, nullable: boolean) => ({
  name,
  type: "string",
  nullable,
  isPrimary: false,
  provenance: "sampled" as const,
});

describe("the columns of a value", () => {
  test("are the time, the line and the fields of its lines, each of which may be in some alone", async () => {
    const lineFields = listed(
      ["_stream_id", 9],
      ["line", 4],
      ["app", 9],
      ["_time", 9],
      ["_msg", 9],
      ["_stream", 9],
      ["level", 8],
    );
    const { send, requests } = scripted({ lineFields });
    expect(await describeOne(send, ["a b", 'a"b'])).toEqual({
      path: ["a b", 'a"b'],
      columns: [
        TIME,
        LINE,
        sampled("app", false),
        sampled("level", true),
        sampled("line (2)", true),
        sampled("_stream", false),
        sampled("_stream_id", false),
      ],
      indexes: [],
      foreignKeys: [],
    });
    expect(requests.map(({ route, params }) => [route, params?.query])).toEqual([["lineFields", '{"a b"="a\\"b"}']]);
    expect(requests.map(windowOf)).toEqual([DAY]);
  });

  test("are at most a thousand, and a text that some lines do not have is said", async () => {
    const lineFields = listed(["_time", 2], ["_msg", 1], ...names(1_500).map((name) => [name, 1] as const));
    const { columns } = await describeOne(scripted({ lineFields }).send, ["app", "a"]);
    expect([columns.length, columns[1]]).toEqual([1_000, { ...LINE, nullable: true }]);
    const none = await describeOne(scripted({ lineFields: listed() }).send, ["app", "a"]);
    expect(none.columns.map(({ name }) => name)).toEqual(["time", "line"]);
  });

  test("of a path that is no value are asked for by nobody", async () => {
    const { send, requests } = scripted({});
    await expect(describeOne(send, ["app"])).rejects.toMatchObject({ kind: "refused-before-send" });
    expect(requests).toEqual([]);
  });
});

describe("all values described at once", () => {
  test("have the stream fields found together, in two requests", async () => {
    const { send, requests } = scripted({ fields: listed("env", "and"), values: listed(...names(3)) });
    const { details, truncated } = await describeAll(send, ["and"]);
    expect(details.map(({ path }) => path)).toEqual(names(3).map((name) => ["and", name]));
    expect(details[2]?.columns).toEqual([
      TIME,
      { ...LINE, nullable: true },
      sampled("and", false),
      sampled("env", true),
    ]);
    expect(truncated).toBeUndefined();
    expect(requests.map(({ route, params }) => [route, params?.query])).toEqual([
      ["values", "*"],
      ["fields", '{"and"!=""}'],
    ]);
  });

  test("are 200, or as many as were asked for, and say so", async () => {
    const { send } = scripted({ fields: listed("app"), values: listed(...names(201)) });
    const { details, truncated } = await describeAll(send, ["app"]);
    expect([details.length, truncated]).toEqual([200, { limit: 200, reason: "The first 200 by name are described." }]);
    expect((await describeAll(send, ["app"], 201)).truncated).toBeUndefined();
    expect((await describeAll(send, ["app"], 5)).details).toHaveLength(5);
  });
});
