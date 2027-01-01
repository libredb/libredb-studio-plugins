/** Figures over groups: what is asked for, which groups are shown, and what a value that is not there becomes. */
import { describe, expect, test } from "bun:test";
import { readGroups } from "../../src/groups";
import { askedGroups, EMPTY, figuresOf, leaf, pivot, SPLIT, tableOf } from "../helpers/pivots";
import { RED, refused, scripted, searchOf } from "../helpers/scripted";

async function read(line: string, rows: readonly object[] | undefined, storage?: unknown) {
  const { send, requests } = scripted({ search: pivot(rows), ...(storage === undefined ? {} : { storage }) });
  const { source, pageApplied, warnings = [] } = await readGroups(send, figuresOf("groups", `# since=1h ${line}\n*`));
  expect(pageApplied).toBeFalse();
  const search = requests.find(({ route }) => route === "search");
  if (search === undefined) throw new Error("no search was sent");
  return { ...(await tableOf(source)), said: warnings.map(({ message }) => message), search, requests };
}
const counted = (key: string, count: number) => leaf([key], { "#": count });
const numbered = (count: number) => Array.from({ length: count }, (_, at) => counted(`g${at}`, count - at));

describe("what is asked for", () => {
  test("every group up to 10,001, whatever limit says, and the number of messages once", async () => {
    for (const line of ["groups=app", "groups=app limit=3", "groups=app metrics=count"]) {
      // oxlint-disable-next-line no-await-in-loop -- one line at a time, so a failure names it.
      const { search, requests } = await read(line, [counted("a", 1)]);
      expect(askedGroups(search)).toBe(10_001);
      expect(searchOf(search).type.series).toEqual([{ id: "#", type: "count" }]);
      expect(requests.map(({ route }) => route).sort()).toEqual(["search", "storage"]);
    }
  });

  test("the figures by their text, and beside them how many values each field has, once", async () => {
    const metrics = "count,avg:ms,percentile:ms:95,card:user,count:ms,latest:app";
    const { search } = await read(`metrics=${metrics}`, undefined);
    expect(searchOf(search).type).toMatchObject({
      row_groups: [],
      series: [
        { id: "#", type: "count" },
        { id: "avg:ms", type: "avg", field: "ms" },
        { id: "percentile:ms:95", type: "percentile", field: "ms", percentile: 95 },
        { id: "card:user", type: "card", field: "user" },
        { id: "count:ms", type: "count", field: "ms" },
        { id: "latest:app", type: "latest", field: "app" },
        { id: "#0", type: "count", field: "ms" },
      ],
    });
  });
});

describe("the table", () => {
  test("is the fields and the figures as they were written, the largest group first", async () => {
    const rows = [
      leaf(["a", "1"], { "#0": 2, "avg:ms": 1.5, "#": 2 }),
      leaf(["b", "2"], { "#": 9, "#0": 9, "avg:ms": 7 }),
      leaf(["c", "3"], { "avg:ms": 3, "#": 2, "#0": 1 }),
    ];
    const { columns, rows: table, said } = await read("groups=app,level metrics=count,avg:ms", rows);
    expect(columns).toEqual(["app", "level", "count", "avg:ms"]);
    expect(table).toEqual([
      ["b", 2, 9, 7],
      ["a", 1, 2, 1.5],
      ["c", 3, 2, 3],
    ]);
    expect(said).toEqual([]);
  });

  test("without groups is one row, also where nothing matches", async () => {
    const all = await read("metrics=count,max:ms", [leaf([], { "#": 3, "#0": 2, "max:ms": 8 })]);
    expect(all).toMatchObject({ columns: ["count", "max:ms"], rows: [[3, 8]], said: [] });
    const none = await read("metrics=count,max:ms", [leaf([], { "#": 0, "#0": 0, "max:ms": "-Infinity" })]);
    expect(none.rows).toEqual([[0, undefined]]);
    expect(none.said).toEqual([expect.stringContaining("The server answers no matching message between")]);
  });

  test("is empty where no group matches, which the server writes without rows", async () => {
    const none = await read("groups=app", undefined);
    expect([none.columns, none.rows]).toEqual([["app", "count"], []]);
    expect(none.said).toEqual([expect.stringContaining("no matching message")]);
    expect((await read("groups=app", undefined, RED)).said).toEqual([expect.stringContaining("state as red")]);
  });

  test("has names of its own where a figure is called like a field", async () => {
    expect((await read("groups=count", [counted("a", 1)])).columns).toEqual(["count", "count (2)"]);
  });

  test("leaves a figure out where no message of the group has the field, whatever the server writes there", async () => {
    const values = [0, "Infinity", "-Infinity", "NaN"];
    const rows = values.map((value, at) => leaf([`g${at}`], { "#": 4, "#0": 0, "avg:ms": value, "card:ms": 0 }));
    const { rows: table } = await read("groups=app metrics=avg:ms,card:ms", rows);
    expect(table).toEqual(values.map((_, at) => [`g${at}`, undefined, 0]));
  });

  test("shows a figure that is a text as one, and a list as one", async () => {
    const rows = [leaf(["a"], { "#": 2, "latest:zip": "0029" }), leaf(["b"], { "#": 1, "latest:zip": ["1", "2"] })];
    expect((await read("groups=app metrics=latest:zip", rows)).rows).toEqual([
      ["a", "0029"],
      ["b", ["1", "2"]],
    ]);
  });

  test("leaves the latest value out where the server does, which counts no values of a field of texts", async () => {
    const { rows, search } = await read("groups=app metrics=latest:message", [leaf(["a"], { "#": 1 })]);
    expect(rows).toEqual([["a", undefined]]);
    expect(searchOf(search).type.series).toEqual([
      { id: "#", type: "count" },
      { id: "latest:message", type: "latest", field: "message" },
    ]);
  });
});

describe("how many groups are shown", () => {
  test("is what limit says, with the number of them all", async () => {
    const cut = await read("groups=app limit=15", numbered(97));
    expect([cut.rows.length, cut.rows[0], cut.rows[14]]).toEqual([15, ["g0", 97], ["g14", 83]]);
    expect(cut.said).toEqual(["The 15 groups with the most messages are shown, of 97. Raise limit to see more."]);
    expect((await read("groups=app limit=97", numbered(97))).said).toEqual([]);
    expect((await read("groups=app limit=1", numbered(2))).said[0]).toStartWith("The group with the most messages is");
  });

  test("is every one up to 10,000, and where more may be there that is said, also with a small limit", async () => {
    const whole = await read("groups=app", numbered(10_000));
    expect([whole.rows.length, whole.said]).toEqual([10_000, []]);
    const said =
      "There are more than 10,000 groups here, so figures can be too low and a larger group can be missing. Narrow the query.";
    const more = await read("groups=app", numbered(10_001));
    expect([more.rows.length, more.said]).toEqual([10_000, [said]]);
    const few = await read("groups=app limit=5", numbered(10_001));
    expect([few.rows.length, few.said]).toEqual([5, [said]]);
  });

  test("counts the group without a value as shown, and not as one that was asked for", async () => {
    const empty = leaf([EMPTY], { "#": 5_000 });
    const whole = await read("groups=app", [...numbered(10_000), empty]);
    expect([whole.rows.length, whole.said]).toEqual([
      10_000,
      ["The 10,000 groups with the most messages are shown, of 10,001. Narrow the query to see the others."],
    ]);
    expect(whole.rows[5_001]).toEqual([undefined, 5_000]);
    const both = await read("groups=app,env limit=1", [leaf(["a", "b"], { "#": 1 }), leaf([EMPTY, EMPTY], { "#": 7 })]);
    expect(both.rows).toEqual([[undefined, undefined, 7]]);
  });

  test("is fewer with many figures, since an answer is asked for 32,000 values", async () => {
    const figures = Array.from({ length: 19 }, (_, at) => `card:f${at}`);
    const values = Object.fromEntries(figures.map((id) => [id, 1]));
    const rows = Array.from({ length: 1_601 }, (_, at) => leaf([`v${at}`], { "#": 1, ...values }));
    const { rows: table, said, search } = await read(`groups=app metrics=${figures.join()}`, rows);
    expect([askedGroups(search), table.length]).toEqual([1_601, 1_600]);
    expect(said).toEqual([
      "There are more than 1,600 groups here, so figures can be too low and a larger group can be missing. Narrow the query, or take fewer figures.",
    ]);
    // The number of values of each field is asked for too.
    const means = Array.from({ length: 10 }, (_, at) => `avg:f${at}`);
    expect(askedGroups((await read(`groups=app metrics=${means.join()}`, undefined)).search)).toBe(1_524);
  });
});

describe("the values of a group", () => {
  const keys = async (fields: string, ...of: readonly (readonly string[])[]) => {
    const { rows } = await read(
      `groups=${fields}`,
      of.map((key) => leaf(key, { "#": 1 })),
    );
    return rows.map((row) => row.slice(0, -1));
  };

  test("are absent where the message has no such field", async () => {
    expect(await keys("a,b", ["x", EMPTY], [EMPTY, "y"], [EMPTY, EMPTY])).toEqual([
      ["x", undefined],
      [undefined, "y"],
      [undefined, undefined],
    ]);
  });

  test("are the text where a second group has the same, since one of them holds it as a value", async () => {
    expect(await keys("a", [EMPTY], ["x"], [EMPTY])).toEqual([[EMPTY], ["x"], [EMPTY]]);
    expect(await keys("a,b", [EMPTY, "x"], [EMPTY, "x"], [EMPTY, "y"])).toEqual([
      [EMPTY, "x"],
      [EMPTY, "x"],
      [undefined, "y"],
    ]);
  });

  test("are numbers where every one of them reads as it was written", async () => {
    expect(await keys("a", ["12"], ["-1.5"], [EMPTY])).toEqual([[12], [-1.5], [undefined]]);
    for (const text of ["007", "1e3", "9007199254740993", "", "Infinity", "x", "1.0", " 1"]) {
      // oxlint-disable-next-line no-await-in-loop -- one text at a time, so a failure names it.
      expect(await keys("a", ["12"], [text])).toEqual([["12"], [text]]);
    }
  });

  test("are whole where one holds the sign between two, and refused where that cannot be told", async () => {
    expect(await keys("a", ["x", "y"], ["", ""])).toEqual([[`x${SPLIT}y`], [SPLIT]]);
    await expect(keys("a,b", ["x", "y", "z"])).rejects.toMatchObject({
      kind: "database",
      message:
        "A value of these fields holds the sign U+2E31, by which Graylog separates groups, so the groups cannot be told apart. Group by one field at a time.",
    });
  });
});

test.each<[string, unknown]>([
  ["rows that are no list", "x"],
  ["a row without a key", [{ source: "leaf", values: [] }]],
  ["a key that is no text", [leaf([1 as never], { "#": 1 })]],
  ["fewer values than fields", [leaf([], { "#": 1 })]],
  ["no number of messages", [leaf(["a"], {})]],
  ["a number of messages that is none", [leaf(["a"], { "#": "5" })]],
  ["no number of values", [leaf(["a"], { "#": 5, "avg:ms": 1 })]],
  ["a figure that is an object", [leaf(["a"], { "#": 5, "#0": 1, "avg:ms": {} })]],
])("an answer with %s is none of Graylog's", async (_what, rows) => {
  await expect(read("groups=app metrics=avg:ms", rows as never)).rejects.toThrow("not one of Graylog");
});

test("a row of another source is no group", async () => {
  const total = { ...leaf([], { "#": 9 }), source: "non-leaf" };
  expect((await read("groups=app", [counted("a", 1), total])).rows).toEqual([["a", 1]]);
});

test("a state that is not told is said, and a refused search ends the read", async () => {
  const unknown = await read("groups=app", [counted("a", 1)], refused(403, "storage"));
  expect(unknown.said).toEqual([expect.stringContaining("does not tell this sign-in the state")]);
  const { send } = scripted({ search: refused(403, "search") });
  await expect(readGroups(send, figuresOf("groups", "# groups=a\n*"))).rejects.toMatchObject({ kind: "permission" });
});
