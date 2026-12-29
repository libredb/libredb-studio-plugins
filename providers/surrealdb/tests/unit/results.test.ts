/** Values as rows: which columns there are and when, and how much of a result is held. */
import { describe, expect, test } from "bun:test";
import { HeldRows, Room, RowMaker } from "../../src/results";
import type { WireValue } from "../../src/wire-value";
import { int, list, NONE, record, text } from "../helpers/fake-server";
import { readSource } from "../helpers/served";

const NULL = { value: "null" };
const parts = (values: readonly WireValue[], maker = new RowMaker()) => [...maker.rows(values)];
const names = (columns: readonly { readonly name: string }[]) => columns.map(({ name }) => name);

describe("the rows", () => {
  test("have id first where the first record has it, and the others as they come", () => {
    const [part] = parts([
      record({ age: int(1), id: text("a:1"), name: text("x") }),
      record({ zip: int(2), id: text("a:2") }),
    ]);
    expect(part).toEqual({
      newColumns: [
        { name: "id", type: "string" },
        { name: "age", type: "int" },
        { name: "name", type: "string" },
        { name: "zip", type: "int" },
      ],
      rows: [
        ["a:1", 1, "x", undefined],
        ["a:2", undefined, undefined, 2],
      ],
    });
  });

  test("tell a member that is null from one that is not there", () => {
    expect(parts([record({ a: NULL, b: NONE }), record({ a: int(1) })])[0]).toEqual({
      newColumns: [{ name: "a", type: "int" }],
      rows: [[null], [1]],
    });
  });

  test("put a value that is no object under value, beside the members of one that is", () => {
    expect(parts([int(1), record({ value: text("x"), a: int(2) }), NONE])[0]).toEqual({
      newColumns: [
        { name: "value", type: "int" },
        { name: "a", type: "int" },
      ],
      rows: [
        [1, undefined],
        ["x", 2],
        [null, undefined],
      ],
    });
  });

  test("add a column with the first part that has it, as wide as all the columns by then", () => {
    const maker = new RowMaker();
    expect(names(parts([record({ a: int(1) })], maker)[0]?.newColumns ?? [])).toEqual(["a"]);
    expect(parts([record({ b: int(2) })], maker)[0]).toEqual({
      newColumns: [{ name: "b", type: "int" }],
      rows: [[undefined, 2]],
    });
  });

  test("are made 256 at a time", () => {
    expect(parts(Array.from({ length: 600 }, () => int(1))).map(({ rows }) => rows.length)).toEqual([256, 256, 88]);
  });

  test("have at most 10,000 columns", () => {
    const wide = (count: number) =>
      record(Object.fromEntries(Array.from({ length: count }, (_, at) => [`m${at}`, int(1)])));
    expect(() => parts([wide(10_000)])).not.toThrow();
    expect(() => parts([wide(10_001)])).toThrow("more than 10,000 different members");
  });
});

describe("held rows", () => {
  const hold = (values: readonly WireValue[], { room = new Room(1_000_000), offset = 0, limit = 100 } = {}) => {
    const held = new HeldRows(room, offset, limit);
    held.add(values);
    return held;
  };
  const counts = (count: number) => Array.from({ length: count }, (_, at) => record({ n: int(at) }));

  test("are the page's, and count the statement's only where these are all of them", async () => {
    const all = await readSource(hold(counts(3)).source());
    expect(all).toMatchObject({ rows: [{ n: 0 }, { n: 1 }, { n: 2 }], rowCount: 3 });
    const page = await readSource(hold(counts(10), { offset: 4, limit: 2 }).source());
    expect(page.rows).toEqual([{ n: 4 }, { n: 5 }]);
    expect(page.rowCount).toBeUndefined();
    expect((await readSource(hold(counts(2), { limit: 2 }).source())).rowCount).toBeUndefined();
    expect((await readSource(hold(counts(3), { offset: 5 }).source())).rows).toEqual([]);
  });

  test("over several parts begin where the page does", async () => {
    const held = new HeldRows(new Room(1_000_000), 3, 4);
    for (let each = 0; each < 5; each += 1) held.add(counts(2));
    expect((await readSource(held.source())).rows).toEqual([{ n: 1 }, { n: 0 }, { n: 1 }, { n: 0 }]);
    expect(held.partial).toBe(true);
    expect(held.cut).toBe(false);
  });

  test("end where the room does, which the results of a run share", async () => {
    const room = new Room(200);
    const first = hold([text("x".repeat(60)), text("y".repeat(60))], { room });
    expect(first).toMatchObject({ count: 1, cut: true, partial: true });
    expect(hold([text("y".repeat(60))], { room })).toMatchObject({ count: 0, partial: true });
    expect((await readSource(first.source())).rowCount).toBeUndefined();
  });

  test("take room for themselves and for each list and record in them", () => {
    const empties = (count: number) => Array.from({ length: count }, () => list());
    expect(hold(empties(100), { room: new Room(1_450) }).count).toBe(10);
    expect(hold([list(...empties(100))], { room: new Room(4_000) }).count).toBe(0);
    expect(hold([list(...empties(100))], { room: new Room(4_600) }).count).toBe(1);
  });

  test("a column of a later part is added with its rows", async () => {
    const held = new HeldRows(new Room(1_000_000), 0, 100);
    held.add([record({ a: int(1) })]);
    held.add([record({ b: int(2) })]);
    const { columns, rows } = await readSource(held.source());
    expect(names(columns)).toEqual(["a", "b"]);
    expect(rows).toEqual([{ a: 1 }, { b: 2 }]);
  });

  test("of a list of nothing are none, and are counted", async () => {
    expect(await readSource(hold([]).source())).toEqual({ columns: [], rows: [], rowCount: 0 });
  });
});
