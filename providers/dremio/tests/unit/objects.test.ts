/** The tree: which requests it takes, what each entry becomes, and where each walk ends. */
import { describe, expect, test } from "bun:test";
import { withinTotal } from "../../src/answer-total";
import type { JsonObject } from "../../src/answer";
import type { DremioRequest } from "../../src/client";
import { DremioError } from "../../src/errors";
import { countObjects, describeAll, describeOne, listContainers, listObjects, readTop } from "../../src/objects";
import { refusalOf } from "../../src/refusals";
import { type } from "../helpers/fake-dremio";
import { refused, scripted } from "../helpers/scripted";
import { refusal } from "../helpers/statements";

const container = (path: readonly string[], containerType: string, id = path.join("/")): JsonObject => ({
  id,
  path,
  type: "CONTAINER",
  containerType,
});
const folder = (...path: string[]) => container(path, "FOLDER");
const table = (...path: string[]): JsonObject => ({ id: "t", path, type: "DATASET", datasetType: "PROMOTED" });
const view = (...path: string[]): JsonObject => ({ id: "v", path, type: "DATASET", datasetType: "VIRTUAL" });
const file = (...path: string[]): JsonObject => ({ id: "f", path, type: "FILE" });

/** A `Send` over `entries`: what each path holds is the entries one name longer. */
function catalog(
  entries: readonly JsonObject[],
  over: (request: DremioRequest) => JsonObject | Error | undefined = () => undefined,
) {
  const made = scripted({
    top: { data: entries.filter(({ path }) => (path as string[]).length === 1) },
    entry: (request) => {
      const done = over(request);
      if (done !== undefined) return done;
      const names = request.parts as readonly string[];
      const isBelow = (path: readonly string[]) =>
        path.length === names.length + 1 && names.every((name, at) => name === path[at]);
      const self = entries.find(({ path }) => (path as string[]).join("\0") === names.join("\0"));
      if (self === undefined) return refused(404, "entry", "Could not find entity");
      return { ...self, children: entries.filter(({ path }) => isBelow(path as string[])) };
    },
  });
  return { ...made, scope: { send: made.send, context: undefined as readonly string[] | undefined } };
}

const LAKE = [
  container(["lake"], "SOURCE"),
  folder("lake", "sales"),
  folder("lake", "sales", "eu.north"),
  folder("lake", "sales", "eu.north", 'a"b'),
  folder("lake", "Zebra"),
  container(["lake", "raw"], "FOLDER", "dremio:/lake/raw"),
  table("lake", "orders"),
  table("lake", "Äpfel"),
  view("lake", "sales", "eu.north", "v"),
  container(["lake", "f"], "FUNCTION"),
  file("lake", "a.csv"),
  { id: "x", path: ["lake", "x"], type: "SOMETHING" },
];

/** Names Dremio may list and no address can hold: a step in a path, and one that is over 8,000 bytes once encoded. */
const UNADDRESSABLE = ["..", "\u65e5".repeat(890)];

/** Where the tree shows what stands in `lake` and in no folder of it. */
const DIRECT = ["lake", "(not in a folder)"];

describe("the containers", () => {
  test("of the top are the spaces, the sources and the home, in one order", async () => {
    const entries = [
      container(["lake"], "SOURCE"),
      container(["Business"], "SPACE"),
      container(["@ada.example"], "HOME"),
      container(["nas"], "FOLDER"),
      container(["f"], "FUNCTION"),
      table("t"),
    ];
    const { scope, requests } = catalog(entries);
    expect(await listContainers({ ...scope, context: ["LAKE", "sales"] })).toEqual([
      { path: ["@ada.example"], name: "@ada.example", level: 0 },
      { path: ["Business"], name: "Business", level: 0 },
      { path: ["lake"], name: "lake", level: 0, isSessionDefault: true },
      { path: ["nas"], name: "nas", level: 0 },
    ]);
    expect(requests).toEqual([{ operation: "top" }]);
  });

  test("below one are its folders at every depth, spelled for a statement and named for a reader", async () => {
    const { scope, requests } = catalog(LAKE);
    expect(await listContainers({ ...scope, context: ["lake", "SALES", "eu.north"] }, ["lake"])).toEqual([
      { path: DIRECT, name: "(not in a folder)", level: 1 },
      { path: ["lake", '"Zebra"'], name: "Zebra", level: 1 },
      { path: ["lake", '"sales"'], name: "sales", level: 1 },
      { path: ["lake", '"sales"."eu.north"'], name: 'sales."eu.north"', level: 1, isSessionDefault: true },
      { path: ["lake", '"sales"."eu.north"."a""b"'], name: 'sales."eu.north"."a""b"', level: 1 },
    ]);
    // What only stands in the storage is not entered.
    expect(requests.map(({ parts }) => parts?.join("/")).filter((path) => path === "lake/raw")).toEqual([]);
    expect(requests).toHaveLength(5);
    expect(requests[0]).toEqual({ operation: "entry", parts: ["lake"], query: { maxChildren: "500" } });
  });

  test("of a space hold a place for what is in no folder, where there is such a thing or no folder", async () => {
    const space = container(["s"], "SPACE");
    const names = async (...entries: JsonObject[]) =>
      (await listContainers(catalog([space, ...entries]).scope, ["s"])).map(({ name }) => name);
    expect(await names()).toEqual(["(not in a folder)"]);
    expect(await names(folder("s", "a"))).toEqual(["a"]);
    // A folder the tree cannot name is none it shows.
    expect(await names(folder("s", "a\tb"))).toEqual(["(not in a folder)"]);
    expect(await names(folder("s", "a"), view("s", "v"))).toEqual(["(not in a folder)", "a"]);
    // A folder of that name is another place.
    expect(await listContainers(catalog([space, folder("s", "(not in a folder)")]).scope, ["s"])).toEqual([
      { path: ["s", '"(not in a folder)"'], name: '"(not in a folder)"', level: 1 },
    ]);
    const { scope } = catalog([space, view("s", "v")]);
    expect(await listContainers({ ...scope, context: ["S"] }, ["s"])).toMatchObject([{ isSessionDefault: true }]);
  });

  test("16 folders deep are the deepest", async () => {
    const path = Array.from({ length: 20 }, (_, at) => `d${at}`);
    const { scope } = catalog([
      container(["s"], "SPACE"),
      ...path.map((_, at) => folder("s", ...path.slice(0, at + 1))),
    ]);
    expect(await listContainers(scope, ["s"])).toHaveLength(16);
  });

  test("that this user may not see leave the others, and one refused itself says so", async () => {
    for (const status of [403, 404]) {
      const { scope } = catalog(LAKE, ({ parts }) => (parts?.[1] === "Zebra" ? refused(status, "entry") : undefined));
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      expect(await listContainers(scope, ["lake"])).toHaveLength(5);
    }
    const { scope } = catalog(LAKE, () => refused(403, "entry"));
    expect(await refusal(listContainers(scope, ["lake"]))).toMatchObject({
      kind: "permission",
      message: "Dremio does not show this folder to this user.",
    });
    const lost = catalog(LAKE, ({ parts }) => (parts?.[1] === "Zebra" ? refused(503, "entry") : undefined));
    expect((await refusal(listContainers(lost.scope, ["lake"]))).kind).toBe("connection");
  });

  test("whose name cannot stand in an address leave the others, and stand in the tree themselves", async () => {
    for (const name of UNADDRESSABLE) {
      const { scope } = catalog([...LAKE, folder("lake", name)]);
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const names = (await listContainers(scope, ["lake"])).map((each) => each.path[1]);
      expect(names).toHaveLength(6);
      expect(names).toContain(`"${name}"`);
    }
  });

  test("that the token makes too long fail the list, which would lack what stands in them", async () => {
    // Opened later, such a folder can be taken: the server takes a little more on a connection it has used before.
    for (const name of ["Zebra", "\u65e5".repeat(450)]) {
      for (const status of [414, 431]) {
        const { scope } = catalog([...LAKE, folder("lake", name)], ({ parts }) =>
          parts?.[1] === name ? refused(status, "entry") : undefined,
        );
        const words = expect.stringContaining("with the token sent beside it, is longer than Dremio takes");
        // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
        expect((await refusal(listContainers(scope, ["lake"]))).message).toEqual(words);
        // oxlint-disable-next-line no-await-in-loop -- as above.
        expect(await countObjects(scope, ["lake", `"${name}"`])).toMatchObject({ table: { unavailable: words } });
      }
    }
  });

  test.each(["authentication", "cancelled", "timeout", "byte-budget-refusal", "connection"] as const)(
    "are not listed in part where one read ends with %s",
    async (kind) => {
      const { scope } = catalog(LAKE, ({ parts }) =>
        parts?.[1] === "Zebra" ? new DremioError(kind, "ended") : undefined,
      );
      expect(await refusal(listContainers(scope, ["lake"]))).toMatchObject({ kind, message: "ended" });
    },
  );

  test("Dremio fails to read with its own words leave the others, and say why where they are opened", async () => {
    const failed = refused(500, "entry", "IOException: cannot be read");
    const { scope } = catalog(LAKE, ({ parts }) => (parts?.[1] === "Zebra" ? failed : undefined));
    expect((await listContainers(scope, ["lake"])).map(({ name }) => name)).toContain("Zebra");
    const why = "Dremio could not answer: IOException: cannot be read.";
    expect(await countObjects(scope, ["lake", '"Zebra"'])).toMatchObject({ table: { unavailable: why } });
    expect((await refusal(listObjects(scope, ["lake", '"Zebra"'], "table"))).message).toBe(why);
  });

  test("Dremio fails to read without its own words fail the list", async () => {
    const failed = refusalOf(500, { moreInfo: "x" }, { operation: "entry", typedToken: true, secretForms: [] });
    const { scope } = catalog(LAKE, ({ parts }) => (parts?.[1] === "Zebra" ? failed : undefined));
    expect((await refusal(listContainers(scope, ["lake"]))).kind).toBe("connection");
  });

  test("fail where the space or the source is what Dremio fails to read", async () => {
    const { scope } = catalog(LAKE, () => refused(500, "entry", "IOException: cannot be read"));
    expect((await refusal(listContainers(scope, ["lake"]))).message).toContain("cannot be read");
  });

  test("have no folders of their own", async () => {
    expect(() => listContainers(catalog(LAKE).scope, ["lake", '"sales"'])).toThrow("Nothing was sent.");
  });
});

describe("the bounds of a walk", () => {
  const space = container(["s"], "SPACE");

  test("1,000 spaces, 2,000 folders and 500 requests", async () => {
    const spaces = Array.from({ length: 1_001 }, (_, at) => container([`s${at}`], "SPACE"));
    expect(await listContainers(catalog(spaces.slice(1)).scope)).toHaveLength(1_000);
    expect((await refusal(listContainers(catalog(spaces).scope))).message).toContain("more than 1,000 spaces");

    const folders = Array.from({ length: 2_001 }, (_, at) => folder("s", `f${at}`));
    expect((await refusal(listContainers(catalog([space, ...folders]).scope, ["s"]))).message).toContain(
      "more than 2,000 folders",
    );
    const { scope, requests } = catalog([space, ...folders.slice(0, 600)]);
    expect((await refusal(listContainers(scope, ["s"]))).message).toContain("more than 500 requests");
    expect(requests.length).toBeLessThanOrEqual(501);
  });

  test("a page that is handed out again, and 100 pages without an entry", async () => {
    const again = catalog([space], () => ({ ...space, children: [folder("s", "a")], nextPageToken: "same" }));
    expect((await refusal(listObjects(again.scope, ["s"], "table"))).message).toContain("or one page twice");
    expect(again.requests).toHaveLength(2);
    let nth = 0;
    const empty = catalog([space], () => ({ ...space, children: [], nextPageToken: `t${(nth += 1)}` }));
    expect((await refusal(listObjects(empty.scope, ["s"], "table"))).message).toContain("without an entry");
    expect(empty.requests).toHaveLength(100);
  });

  test("10,000 entries of a folder", async () => {
    const page = (from: number) => ({
      ...space,
      children: Array.from({ length: 500 }, (_, at) => table("s", `t${from + at}`)),
      nextPageToken: String(from + 500),
    });
    const { scope } = catalog([space], ({ query }) => page(Number(query?.pageToken ?? 0)));
    expect((await refusal(listObjects(scope, ["s"], "table"))).message).toContain("more than 10,000 entries");
    expect(await countObjects(scope, ["s"])).toEqual(
      Object.fromEntries(
        ["table", "view", "function", "file"].map((kind) => [
          kind,
          { unavailable: "This folder has more than 10,000 entries, more than the tree lists. Use the editor." },
        ]),
      ),
    );
  });
});

describe("the objects of a container", () => {
  test("are counted and listed by their kind, a space's own among them", async () => {
    const { scope } = catalog(LAKE);
    expect(await countObjects(scope, ["lake"])).toEqual({
      table: { count: 2 },
      view: { count: 0 },
      function: { count: 1 },
      file: { count: 2 },
    });
    expect(await listObjects(scope, ["lake"], "table")).toEqual([
      { path: ["lake", "orders"], name: "orders", kind: "table" },
      { path: ["lake", "Äpfel"], name: "Äpfel", kind: "table" },
    ]);
    expect((await listObjects(scope, ["lake"], "file")).map(({ name }) => name)).toEqual(["a.csv", "raw/"]);
    expect(await listObjects(scope, ["lake", '"sales"."eu.north"'], "view")).toEqual([
      { path: ["lake", '"sales"."eu.north"', "v"], name: "v", kind: "view" },
    ]);
  });

  test("in no folder have a path of two names, and are counted and described there", async () => {
    const { scope } = catalog(LAKE);
    expect(await listObjects(scope, DIRECT, "table")).toEqual(await listObjects(scope, ["lake"], "table"));
    expect(await countObjects(scope, DIRECT)).toEqual(await countObjects(scope, ["lake"]));
    expect((await describeAll(scope, DIRECT, "table")).details.map(({ path }) => path)).toEqual([
      ["lake", "orders"],
      ["lake", "Äpfel"],
    ]);
  });

  test("are read page by page", async () => {
    const { scope, requests } = catalog(LAKE, ({ query }) =>
      query?.pageToken === undefined
        ? { ...LAKE[0], children: [table("lake", "b")], nextPageToken: "n=1" }
        : { ...LAKE[0], children: [table("lake", "a")] },
    );
    expect((await listObjects(scope, ["lake"], "table")).map(({ name }) => name)).toEqual(["a", "b"]);
    expect(requests.map(({ query }) => query)).toEqual([
      { maxChildren: "500" },
      { maxChildren: "500", pageToken: "n=1" },
    ]);
  });

  test("that this user may not see are not a count of none", async () => {
    const { scope } = catalog(LAKE, () => refused(403, "entry"));
    expect(await countObjects(scope, ["lake"])).toMatchObject({
      table: { unavailable: "Dremio does not show this folder to this user." },
    });
    const lost = catalog(LAKE, () => refused(503, "entry"));
    expect((await refusal(countObjects(lost.scope, ["lake"]))).kind).toBe("connection");
  });

  test("a path that names none is not sent", async () => {
    const { scope, requests } = catalog(LAKE);
    for (const path of [[], [""], ["lake", '"open'], ["lake", "a", "b"]]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      expect((await refusal(listObjects(scope, path, "table"))).kind).toBe("refused-before-send");
    }
    for (const path of [["lake"], ["lake", ""], ["lake", "", "t"]]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await refusal(describeOne(scope, path))).kind).toBe("refused-before-send");
    }
    expect(requests).toEqual([]);
  });
});

describe("what the tree cannot name", () => {
  const ODD = ["a\tb", "a\nb", "x".repeat(1_025)];
  const LEFT = (count: number) =>
    `the names the tree can hold; ${count} more left out, whose name holds a control character or is longer than 1,024 characters`;
  const entries = [
    container(["s"], "SPACE"),
    folder("s", "a"),
    table("s", "t"),
    ...ODD.flatMap((name) => [folder("s", name), table("s", name)]),
    container(["s", "raw\tb"], "FOLDER", "dremio:/s/raw"),
  ];

  test("is left out of the list and told with the count", async () => {
    const { scope, requests } = catalog(entries);
    expect((await listContainers(scope, ["s"])).map(({ name }) => name)).toEqual(["(not in a folder)", "a"]);
    // A folder that is left out is not entered.
    expect(requests).toHaveLength(2);
    expect((await listObjects(scope, ["s"], "table")).map(({ name }) => name)).toEqual(["t"]);
    expect(await countObjects(scope, ["s"])).toEqual({
      table: { count: 1, sampledFrom: LEFT(3) },
      view: { count: 0 },
      function: { count: 0 },
      file: { count: 0, sampledFrom: LEFT(1) },
    });
  });

  test("is told with the columns of its folder", async () => {
    const { details, truncated } = await describeAll(catalog(entries).scope, ["s"], "table");
    expect(details).toHaveLength(1);
    expect(truncated?.reason).toStartWith("1 of 4 are described");
  });

  test("takes nothing from a connection that is closed while the others are read", async () => {
    const closed = new DremioError("connection", "The connection was closed before the request was sent.");
    const { scope } = catalog(entries, ({ parts }) => (parts?.length === 1 ? undefined : closed));
    expect((await refusal(listContainers(scope, ["s"]))).message).toBe(closed.message);
    expect((await refusal(describeAll(scope, ["s"], "table"))).message).toBe(closed.message);
  });
});

describe("an answer of another form", () => {
  test.each([
    [{ ...LAKE[0], path: ["other"] }],
    [{ path: "lake" }],
    [{ path: ["lake"], children: {} }],
    [{ path: ["lake"], children: [1] }],
    [{ path: ["lake"], children: [{ path: ["other", "t"], type: "DATASET" }] }],
    [{ path: ["lake"], children: [{ path: ["lake", 5], type: "DATASET" }] }],
    [{ path: ["lake"], children: [], nextPageToken: "a b" }],
    [{ path: ["lake"], children: [], nextPageToken: 1 }],
  ])("fails: %j", async (answer) => {
    const { scope } = catalog(LAKE, () => answer as JsonObject);
    expect((await refusal(listObjects(scope, ["lake"], "table"))).message).toBe(
      "The answer does not have the shape of a catalog entry.",
    );
  });

  test("at the top fails", async () => {
    for (const top of [
      {},
      { data: {} },
      { data: [1] },
      { data: [{ path: "lake" }] },
      { data: [{ path: [5] }] },
      { data: [{ path: [] }] },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      expect((await refusal(readTop({ send: scripted({ top }).send, context: undefined }))).kind).toBe("connection");
    }
  });

  test("an entry by name alone is the one of that name", async () => {
    const { scope } = catalog(LAKE, () => ({ name: "Lake", children: [table("LAKE", "t")] }));
    expect(await listObjects(scope, ["lake"], "table")).toHaveLength(1);
  });
});

describe("the columns", () => {
  const fields = [
    { name: "id", type: type("INTEGER") },
    { name: "amount", type: type("DECIMAL", { precision: 10, scale: 2 }) },
  ];

  test("of one object are its fields, without a key, and nullable since Dremio does not say", async () => {
    const { scope, requests } = catalog([container(["lake"], "SOURCE"), { ...table("lake", "t"), fields }]);
    expect(await describeOne(scope, ["lake", "t"])).toEqual({
      path: ["lake", "t"],
      columns: [
        { name: "id", type: "INTEGER", nullable: true, isPrimary: false },
        { name: "amount", type: "DECIMAL(10,2)", nullable: true, isPrimary: false },
      ],
      indexes: [],
      foreignKeys: [],
    });
    expect(requests[0]?.query).toEqual({ exclude: "children" });
  });

  test("more than 6,400, or of another form, fail", async () => {
    for (const [stated, words] of [
      [Array.from({ length: 6_401 }, (_, at) => ({ name: `c${at}` })), "more than 6,400 columns"],
      [{}, "the shape of a catalog entry"],
      [[{}], "the shape of a catalog entry"],
    ] as const) {
      const { scope } = catalog([{ ...table("lake", "t"), fields: stated }]);
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      expect((await refusal(describeOne(scope, ["lake", "t"]))).message).toContain(words);
    }
  });

  test("of a container's tables are read for 100 of them, and say what is left out", async () => {
    const tables = Array.from({ length: 120 }, (_, at) => table("s", `t${String(at).padStart(3, "0")}`));
    const { scope } = catalog([container(["s"], "SPACE"), ...tables], ({ parts }) =>
      parts?.[1] === "t001" ? refused(404, "entry") : undefined,
    );
    const { details, truncated } = await describeAll(scope, ["s"], "table");
    expect(details).toHaveLength(99);
    expect(truncated?.reason).toStartWith("99 of 120 are described");
    expect((await describeAll(scope, ["s"], "table", 1)).truncated?.limit).toBe(1);
    expect(await describeAll(scope, ["s"], "view")).toEqual({ details: [] });
  });

  test("of a table whose address is too long with the token are left out, and the others are read", async () => {
    for (const status of [414, 431]) {
      const { scope } = catalog([container(["s"], "SPACE"), table("s", "a"), table("s", "b")], ({ parts }) =>
        parts?.[1] === "b" ? refused(status, "entry") : undefined,
      );
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const { details, truncated } = await describeAll(scope, ["s"], "table");
      expect(details.map(({ path }) => path)).toEqual([["s", "a"]]);
      expect(truncated?.reason).toStartWith("1 of 2 are described");
    }
  });

  test("of a table whose name cannot stand in an address are left out, and the others are read", async () => {
    for (const name of UNADDRESSABLE) {
      const { scope } = catalog([container(["s"], "SPACE"), table("s", "a"), table("s", name)]);
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      const { details, truncated } = await describeAll(scope, ["s"], "table");
      expect(details.map(({ path }) => path)).toEqual([["s", "a"]]);
      expect(truncated?.reason).toStartWith("1 of 2 are described");
    }
  });
});

test("the answers of one call are bounded together", async () => {
  let asked = 0;
  const bounded = withinTotal(async () => {
    asked += 1;
    return { body: {}, text: "", bytes: 64 * 1_048_576 };
  });
  for (let nth = 0; nth < 4; nth += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, so the fifth is the one refused.
    await bounded({ operation: "top" });
  }
  expect(await refusal(bounded({ operation: "top" }))).toMatchObject({ kind: "byte-budget-refusal" });
  expect(asked).toBe(5);
});
