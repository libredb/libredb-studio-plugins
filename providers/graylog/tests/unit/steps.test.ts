/** Figures over time: a row for each step and a column for each group and figure. */
import { describe, expect, test } from "bun:test";
import { readSteps } from "../../src/steps";
import { askedGroups, EMPTY, figuresOf, leaf, NOW, pivot, tableOf } from "../helpers/pivots";
import { RED, scripted, searchOf } from "../helpers/scripted";

const MINUTE = 60_000;
/** The start of the first step, an hour before now. */
const FIRST = NOW - 3_600_000 - 5_000;
const at = (step: number) => new Date(FIRST + step * MINUTE).toISOString();

async function read(line: string, rows: readonly object[] | undefined, storage?: unknown) {
  const { send, requests } = scripted({ search: pivot(rows), ...(storage === undefined ? {} : { storage }) });
  const { source, warnings = [] } = await readSteps(send, figuresOf("steps", `# ${line}\n*`));
  const search = requests.find(({ route }) => route === "search");
  if (search === undefined) throw new Error("no search was sent");
  return { ...(await tableOf(source)), said: warnings.map(({ message }) => message), search };
}
const count = (key: readonly string[], step: number, messages: number) => leaf([...key, at(step)], { "#": messages });

describe("how many groups are asked for", () => {
  test.each([
    // 13 steps of an hour by 5 minutes: 10,000 rows make 769 groups.
    ["since=1h step=5m groups=app", 769],
    // 61 steps: 163.
    ["since=1h step=1m groups=app", 163],
    // 3,601 steps would make 2, and one more than is shown is asked for.
    ["since=1h step=1s groups=app limit=5", 6],
    // 32,000 values are 8 groups of 3,601 steps.
    ["since=1h step=1s groups=app", 8],
    // Beside a maximum stand the numbers of messages and of values: 5 groups of 2,001 steps.
    ["since=2000m step=1m groups=app metrics=max:a limit=100000", 5],
    // One is shown, and whether there is another has to be known.
    ["since=10000s step=1s groups=app metrics=max:a", 2],
    // A table holds 999 columns behind the time.
    ["since=1d step=1d groups=app limit=100000", 5_000],
  ])("%s: %i", async (line, asked) => {
    const { search } = await read(line, undefined);
    expect(askedGroups(search)).toBe(asked);
  });

  test("none where the steps alone make more values than are asked for", async () => {
    await expect(read("since=10000s step=1s metrics=max:a,min:b", undefined)).rejects.toMatchObject({
      kind: "refused-before-send",
      message:
        "These steps and figures make more values than one request is asked for: take a longer step, a shorter range or fewer figures. Nothing was sent.",
    });
  });

  test("the fields stand before the steps, and without groups the steps alone", async () => {
    const time = { type: "time", fields: ["timestamp"], interval: { type: "timeunit", timeunit: "5m" } };
    const { search } = await read("since=1h step=5m groups=app,env", undefined);
    expect(searchOf(search).type.row_groups).toEqual([{ type: "values", fields: ["app", "env"], limit: 769 }, time]);
    expect(searchOf((await read("since=1h step=5m", undefined)).search).type.row_groups).toEqual([time]);
  });
});

describe("the table", () => {
  test("is a row for each step and a column for each figure", async () => {
    const values = (messages: number, max: unknown) => ({ "#": messages, "#0": messages, "max:ms": max });
    const { columns, rows, said } = await read("since=1h step=1m metrics=count,max:ms", [
      leaf([at(0)], values(3, 7)),
      leaf([at(1)], values(0, "-Infinity")),
      leaf([at(2)], values(1, 5)),
    ]);
    expect(columns).toEqual(["time", "count", "max:ms"]);
    expect(rows).toEqual([
      [at(0), 3, 7],
      [at(1), 0, undefined],
      [at(2), 1, 5],
    ]);
    expect(said).toEqual([]);
  });

  test("has a column for each group, the one with the most messages first, and no cell where a group has no step", async () => {
    const { columns, rows } = await read("since=1h step=1m groups=app,level", [
      count(["a", "3"], 1, 1),
      count(["a", "3"], 2, 0),
      count(["a", "3"], 3, 2),
      count(['b"c', "4"], 0, 9),
      count(['b"c', "4"], 1, 1),
    ]);
    expect(columns).toEqual(["time", '{app="b\\"c", level="4"}', '{app="a", level="3"}']);
    expect(rows).toEqual([
      [at(0), 9, undefined],
      [at(1), 1, 1],
      [at(2), undefined, 0],
      [at(3), undefined, 2],
    ]);
  });

  test("names the figure too where there are several", async () => {
    const row = leaf(["a", at(0)], { "#": 2, "#0": 2, "max:ms": 5, "min:ms": 1 });
    const { columns, rows } = await read("since=1h step=1m groups=app metrics=max:ms,min:ms", [row]);
    expect(columns).toEqual(["time", 'max:ms {app="a"}', 'min:ms {app="a"}']);
    expect(rows).toEqual([[at(0), 5, 1]]);
  });

  test("states times in UTC where the account has another zone", async () => {
    const { rows } = await read("since=12d step=1d", [
      leaf(["2026-12-21T01:00:00.000+03:00"], { "#": 1 }),
      leaf(["2026-12-22T01:00:00.000+03:00"], { "#": 2 }),
    ]);
    expect(rows).toEqual([
      ["2026-12-20T22:00:00.000Z", 1],
      ["2026-12-21T22:00:00.000Z", 2],
    ]);
  });

  test("keeps two groups apart that the server names alike", async () => {
    const { columns, rows } = await read("since=1h step=1m groups=app", [
      count([EMPTY], 0, 5),
      count([EMPTY], 1, 5),
      count([EMPTY], 0, 1),
    ]);
    expect(columns).toEqual(["time", `{app="${EMPTY}"}`, `{app="${EMPTY}"} (2)`]);
    expect(rows).toEqual([
      [at(0), 5, 1],
      [at(1), 5, undefined],
    ]);
  });

  test("bounds the name of a column", async () => {
    const { columns } = await read("since=1h step=1m groups=app", [count(["x".repeat(5_000)], 0, 1)]);
    expect(columns[1]).toHaveLength(303);
  });

  test("is empty where nothing matches, which is said unless the storage is red", async () => {
    const none = await read("since=1h step=1m groups=app", undefined);
    expect([none.columns, none.rows]).toEqual([["time"], []]);
    expect(none.said).toEqual([expect.stringContaining("no matching message")]);
    expect((await read("since=1h step=1m", undefined, RED)).said).toEqual([expect.stringContaining("state as red")]);
  });
});

describe("how many groups are shown", () => {
  const groups = (number: number) =>
    Array.from({ length: number }, (_, index) => [
      count([`g${index}`], 0, 1),
      // The sum over the steps orders them, and no single step does.
      count([`g${index}`], 1, index),
    ]).flat();

  test("is 100, or what limit says, those with the most messages in all", async () => {
    const cut = await read("since=1h step=1m groups=app", groups(150));
    expect([cut.columns.length, cut.columns[1], cut.columns[100]]).toEqual([101, '{app="g149"}', '{app="g50"}']);
    expect(cut.said).toEqual(["The 100 groups with the most messages are shown, of 150. Raise limit to see more."]);
    const more = await read("since=1h step=1m groups=app limit=150", groups(150));
    expect([more.columns.length, more.said]).toEqual([151, []]);
  });

  test("says that figures can be too low where as many came as were asked for", async () => {
    const said =
      "There are more than 162 groups here, so figures can be too low and a larger group can be missing. Narrow the query, or take a longer step.";
    for (const limit of ["", " limit=5"]) {
      // oxlint-disable-next-line no-await-in-loop -- one line at a time.
      expect((await read(`since=1h step=1m groups=app${limit}`, groups(163))).said).toEqual([said]);
    }
    expect((await read("since=1h step=1m groups=app", groups(162))).said[0]).toContain("of 162");
    const empty = count([EMPTY], 0, 1);
    expect((await read("since=1h step=1m groups=app", [...groups(162), empty])).said[0]).toContain("of 163");
  });
});

test.each([["yesterday"], ["2026-12-21T01:00:00Z"], ["2026-13-21T01:00:00.000Z"]])(
  "a step at %j is none of Graylog's",
  async (step) => {
    await expect(read("since=1h step=1m", [leaf([step], { "#": 1 })])).rejects.toThrow("not one of Graylog");
  },
);

test("10,000 rows of 20 figures are read at once", async () => {
  const figures = Array.from({ length: 20 }, (_, index) => `card:f${index}`);
  const values = { "#": 1, ...Object.fromEntries(figures.map((id) => [id, 1])) };
  const rows = Array.from({ length: 160 }, (_, group) =>
    Array.from({ length: 61 }, (__, step) => leaf([`g${group}`, at(step)], values)),
  ).flat();
  const started = performance.now();
  const { columns } = await read(`since=1h step=1m groups=app metrics=${figures.join()} `, rows);
  expect(columns).toHaveLength(461);
  expect(performance.now() - started).toBeLessThan(2_000);
});
