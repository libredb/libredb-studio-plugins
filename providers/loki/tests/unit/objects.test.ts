/** The tree: labels as containers, their values as objects, and what is known of the lines of one. */
import { describe, expect, test } from "bun:test";
import { countValues, describeAll, describeOne, listLabels, listValues } from "../../src/objects";
import type { ApiRequest } from "../../src/routes";
import { refused, scripted } from "../helpers/scripted";

const DAY = 86_400_000_000_000n;
const names = (count: number) => Array.from({ length: count }, (_, at) => `v${String(at).padStart(6, "0")}`);
const windowOf = ({ params }: ApiRequest) => BigInt(params?.end ?? 0) - BigInt(params?.start ?? 0);

describe("the labels", () => {
  test("are the containers, by name, over the last day", async () => {
    const { send, requests } = scripted({ labels: ["env", "app", "\u{1f600}", "a-b", "_x"] });
    expect(await listLabels(send)).toEqual([
      { path: ["_x"], name: "_x", level: 0 },
      { path: ["app"], name: "app", level: 0 },
      { path: ["env"], name: "env", level: 0 },
    ]);
    expect(requests.map(({ route }) => route)).toEqual(["labels"]);
    expect(requests.map(windowOf)).toEqual([DAY]);
    expect(Number(BigInt(requests[0]?.params?.end ?? 0) / 1_000_000n) - Date.now()).toBeLessThan(2);
  });

  test("are none for a tenant without a line", async () => {
    expect(await listLabels(scripted({ labels: undefined }).send)).toEqual([]);
  });

  test("are at most 10,000", async () => {
    expect(await listLabels(scripted({ labels: names(10_000) }).send)).toHaveLength(10_000);
    await expect(listLabels(scripted({ labels: names(10_001) }).send)).rejects.toMatchObject({
      kind: "byte-budget-refusal",
      message: "This tenant has more than 10,000 labels, more than the tree lists.",
    });
  });
});

describe("the values of a label", () => {
  test("are its objects, by code point, without the empty one, which is no label", async () => {
    const { send, requests } = scripted({ labelValues: ["\u{1f600}", "\uff5e", "b", "", 'q"\\\n'] });
    expect((await listValues(send, ["app"])).map(({ path }) => path)).toEqual([
      ["app", "b"],
      ["app", 'q"\\\n'],
      ["app", "\uff5e"],
      ["app", "\u{1f600}"],
    ]);
    expect(requests[0]).toMatchObject({ route: "labelValues", label: "app" });
    expect(requests.map(windowOf)).toEqual([DAY]);
    expect((await listValues(send, ["app"]))[0]).toEqual({ path: ["app", "b"], name: "b", kind: "value" });
  });

  test("are counted, and above 10,000 the first are shown", async () => {
    const exact = scripted({ labelValues: names(10_000) });
    expect(await countValues(exact.send, ["app"])).toEqual({ value: { count: 10_000 } });
    const { send } = scripted({ labelValues: names(29_901).reverse() });
    expect(await countValues(send, ["app"])).toEqual({
      value: { count: 10_000, sampledFrom: "the first 10,000 of 29,901; the others are read with a query" },
    });
    const listed = await listValues(send, ["app"]);
    expect([listed.length, listed[0]?.name, listed.at(-1)?.name]).toEqual([10_000, "v000000", "v009999"]);
  });

  test("of a name that is no label's are asked for by nobody", async () => {
    const { send, requests } = scripted({ labelValues: [] });
    for (const container of [["a/b"], [".."], [""], [], ["app", "x"]]) {
      // oxlint-disable-next-line no-await-in-loop -- one name at a time, so a failure names it.
      await expect(listValues(send, container)).rejects.toMatchObject({ kind: "refused-before-send" });
    }
    expect(requests).toEqual([]);
  });
});

const FIELDS = {
  fields: [
    { label: "ms", type: "int", cardinality: 7, parsers: ["json"] },
    { label: "app", type: "string", cardinality: 1, parsers: null },
    { label: "line", type: "string", cardinality: 1, parsers: null },
    { label: "level", type: "string", cardinality: 2, parsers: ["json"] },
    { label: "odd", type: { a: 1 }, cardinality: 2, parsers: ["json"] },
  ],
};
const TIME = { name: "time", type: "timestamp", nullable: false, isPrimary: false };
const LINE = { name: "line", type: "string", nullable: false, isPrimary: false };
const sampled = (name: string, type: string) => ({
  name,
  type,
  nullable: true,
  isPrimary: false,
  provenance: "sampled" as const,
});

describe("the columns of a value", () => {
  test("are the time, the line, its labels and the fields of its lines", async () => {
    const { send, requests } = scripted({ labels: ["env", "app"], detectedFields: FIELDS });
    expect(await describeOne(send, ["app", 'a"b'])).toEqual({
      path: ["app", 'a"b'],
      columns: [
        TIME,
        LINE,
        sampled("app", "label"),
        sampled("env", "label"),
        sampled("level", "string"),
        sampled("line (2)", "string"),
        sampled("ms", "int"),
        sampled("odd", "string"),
      ],
      indexes: [],
      foreignKeys: [],
    });
    expect(requests.map(({ route, params }) => [route, params?.query])).toEqual([
      ["labels", '{app="a\\"b"}'],
      ["detectedFields", '{app="a\\"b"}'],
    ]);
    expect(requests.map(windowOf)).toEqual([DAY, DAY]);
  });

  test("are the labels alone where the server does not detect fields", async () => {
    for (const status of [403, 404]) {
      const { send } = scripted({ labels: ["app"], detectedFields: refused(status, "detectedFields") });
      // oxlint-disable-next-line no-await-in-loop -- one status at a time.
      expect((await describeOne(send, ["app", "a"])).columns.map(({ name }) => name)).toEqual(["time", "line", "app"]);
    }
    const broken = scripted({ labels: ["app"], detectedFields: refused(500, "detectedFields") });
    await expect(describeOne(broken.send, ["app", "a"])).rejects.toMatchObject({ kind: "database" });
    const without = scripted({ labels: ["app"], detectedFields: {} });
    expect((await describeOne(without.send, ["app", "a"])).columns).toHaveLength(3);
  });

  test("of a path that is no value are asked for by nobody", async () => {
    const { send, requests } = scripted({});
    await expect(describeOne(send, ["app"])).rejects.toMatchObject({ kind: "refused-before-send" });
    expect(requests).toEqual([]);
  });
});

describe("all values described at once", () => {
  test("have the labels found together, in two requests", async () => {
    const { send, requests } = scripted({ labels: ["env", "app"], labelValues: names(3) });
    const { details, truncated } = await describeAll(send, ["app"], undefined);
    expect(details.map(({ path }) => path)).toEqual(names(3).map((name) => ["app", name]));
    expect(details[2]?.columns).toEqual([TIME, LINE, sampled("app", "label"), sampled("env", "label")]);
    expect(truncated).toBeUndefined();
    expect(requests.map(({ route, params }) => [route, params?.query])).toEqual([
      ["labelValues", undefined],
      ["labels", '{app=~".+"}'],
    ]);
  });

  test("are 200, or as many as were asked for, and say so", async () => {
    const { send } = scripted({ labels: ["app"], labelValues: names(201) });
    const { details, truncated } = await describeAll(send, ["app"], undefined);
    expect([details.length, truncated]).toEqual([
      200,
      { limit: 200, reason: "The first 200 by name are described." },
    ]);
    expect((await describeAll(send, ["app"], 201)).truncated).toBeUndefined();
    expect((await describeAll(send, ["app"], 5)).details).toHaveLength(5);
  });
});
