import { describe, expect, test } from "bun:test";
import type { SheetRequest } from "../../src/client";
import { headOf, planHeads, readHeads } from "../../src/heads";
import type { Source } from "../../src/metadata";
import { number, text } from "../helpers/cells";
import { failure } from "../helpers/failure";

const source = (sheetId: number, more: Partial<Source> = {}): Source => ({
  kind: "sheet",
  name: `Sheet ${sheetId}`,
  title: `Sheet ${sheetId}`,
  sheetId,
  gridRows: 1_000,
  gridColumns: 26,
  hidden: false,
  footer: false,
  top: 0,
  left: 0,
  bottom: 1_000,
  right: 26,
  ...more,
});

describe("what is sampled", () => {
  test("is the header row and 20 rows below it, the footer of a table not among them", () => {
    expect(headOf(source(0))).toEqual({ top: 0, left: 0, bottom: 21, right: 26 });
    expect(headOf(source(0, { kind: "range", top: 4, bottom: 90 }))).toMatchObject({ top: 4, bottom: 24 });
    expect(headOf(source(0, { kind: "table", top: 4, bottom: 10, footer: true }))).toMatchObject({ top: 4, bottom: 9 });
    expect(headOf(source(0, { kind: "table", top: 4, bottom: 5, footer: true }))).toMatchObject({ top: 4, bottom: 5 });
    expect(headOf(source(0, { right: 9_000 }))).toMatchObject({ right: 2_000 });
  });
});

describe("the requests for many heads", () => {
  const cells = (sources: readonly Source[]) =>
    sources.map(headOf).reduce((sum, { top, left, bottom, right }) => sum + (bottom - top) * (right - left), 0);

  test("are two at most, with at most 50,000 cells each, in the order of the sources", () => {
    const sources = Array.from({ length: 300 }, (_, at) => source(at));
    const plan = planHeads(sources);
    expect(plan).toHaveLength(2);
    expect(plan.flat()).toEqual(sources.slice(0, plan.flat().length));
    expect(plan.flat().length).toBeGreaterThan(150);
    for (const request of plan) expect(cells(request)).toBeLessThanOrEqual(50_000);
  });

  test("stay within the length of an address, whatever the titles", () => {
    const sources = Array.from({ length: 100 }, (_, at) => source(at, { title: "\u{1f600}".repeat(50), right: 1 }));
    for (const request of planHeads(sources)) {
      const ranges = request.map(({ title }) => ["ranges", `'${title}'!A1:A21`]);
      expect(new URLSearchParams(ranges).toString().length).toBeLessThan(7_100);
    }
  });

  test("of few sheets are one, and of none are none", () => {
    expect(planHeads([source(0), source(1)])).toHaveLength(1);
    expect(planHeads([])).toEqual([]);
  });
});

describe("the columns of a head", () => {
  const size = { gridProperties: { rowCount: 1_000, columnCount: 26 } };
  const answer =
    (...sheets: object[]) =>
    async (_request: SheetRequest) => ({ sheets });
  const rows = [
    [text("Id"), text("Price"), {}, text("When"), text("Mixed"), text("Never")],
    [number(1), number(2, "CURRENCY"), {}, number(5, "DATE"), number(1), {}, {}, text("note")],
    [number(2), {}, {}, number(6, "DATE"), text("x")],
  ].map((values) => ({ values }));

  test("have a type where every filled cell agrees, and say that they were sampled", async () => {
    const one = source(0);
    const heads = await readHeads([one], answer({ properties: size, data: [{ rowData: rows }] }));
    expect(heads.get(one)?.columns.map(({ name, type }) => [name, type])).toEqual([
      ["Id", "number"],
      ["Price", "currency"],
      ["C", "empty"],
      ["When", "date"],
      ["Mixed", "mixed"],
      ["Never", "empty"],
      ["H", "text"],
    ]);
    expect(heads.get(one)?.columns[0]).toEqual({
      name: "Id",
      type: "number",
      nullable: true,
      isPrimary: false,
      provenance: "sampled",
    });
  });

  test("of a named range go by letters, and its first row is a row of values", async () => {
    const range = source(0, { kind: "range", right: 2 });
    const heads = await readHeads(
      [range],
      answer({ properties: size, data: [{ rowData: rows.map(({ values }) => ({ values: values.slice(0, 2) })) }] }),
    );
    expect(heads.get(range)?.columns.map(({ name, type }) => [name, type])).toEqual([
      ["A", "mixed"],
      ["B", "mixed"],
    ]);
  });

  test("of a sheet that is not in the answer are asked for anew", async () => {
    const answered = answer({ properties: { ...size, sheetId: 9 } });
    expect((await failure(readHeads([source(0)], answered))).facts.stale).toBe(true);
  });
});
