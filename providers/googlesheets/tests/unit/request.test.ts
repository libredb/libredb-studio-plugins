import { describe, expect, test } from "bun:test";
import path from "node:path";
import { readRequest } from "../../src/request";
import { failure } from "../helpers/failure";

const plain = { columns: undefined, headerRow: undefined, cells: undefined, show: "values" } as const;

describe("a request", () => {
  test.each([
    ['{"sheet": "Orders"}', { ...plain, kind: "sheet", name: "Orders" }],
    ['{"table": "Invoices"}', { ...plain, kind: "table", name: "Invoices" }],
    [
      '{"range": "Rates", "headerRow": 1, "show": "text"}',
      { ...plain, kind: "range", name: "Rates", headerRow: 1, show: "text" },
    ],
    [
      '\n{"sheet": " a ", "columns": ["B", "A", ""], "headerRow": 0}\n',
      { ...plain, kind: "sheet", name: " a ", columns: ["B", "A", ""], headerRow: 0 },
    ],
    [
      '{"sheet": "Orders", "headerRow": 3, "cells": "B4:H200", "show": "formulas"}',
      {
        ...plain,
        kind: "sheet",
        name: "Orders",
        headerRow: 3,
        cells: { top: 3, left: 1, bottom: 200, right: 8 },
        show: "formulas",
      },
    ],
  ])("%s", (text, request) => {
    expect(readRequest(text)).toEqual(request as never);
  });

  const MARK = "MARKED0815";
  test.each([
    ["nothing", ""],
    ["no JSON", `SELECT ${MARK} FROM x`],
    ["a list", `["${MARK}"]`],
    ["a text", `"${MARK}"`],
    ["null", "null"],
    ["a second object", `{"sheet": "${MARK}"} {"sheet": "b"}`],
    ["no source", '{"columns": ["a"]}'],
    ["two sources", `{"sheet": "${MARK}", "table": "b"}`],
    ["a source without a name", '{"sheet": ""}'],
    ["a source that is no text", '{"sheet": 5}'],
    ["a source that is null", '{"sheet": null}'],
    ["a member written twice", `{"sheet": "a", "sheet": "${MARK}"}`],
    ["a member it does not have", `{"sheet": "a", "${MARK}": 1}`],
    ["a member of every object", `{"sheet": "a", "__proto__": 1}`],
    ["no column", '{"sheet": "a", "columns": []}'],
    ["a column twice", `{"sheet": "a", "columns": ["${MARK}", "${MARK}"]}`],
    ["a column that is no text", '{"sheet": "a", "columns": [1]}'],
    ["columns that are no list", `{"sheet": "a", "columns": "${MARK}"}`],
    ["501 columns", JSON.stringify({ sheet: "a", columns: Array.from({ length: 501 }, (_, at) => `c${at}`) })],
    ["half a row", '{"sheet": "a", "headerRow": 1.5}'],
    ["a row below zero", '{"sheet": "a", "headerRow": -1}'],
    ["a row as a text", '{"sheet": "a", "headerRow": "1"}'],
    ["a row past any sheet", '{"sheet": "a", "headerRow": 1e30}'],
    ["a header row of a table", '{"table": "a", "headerRow": 1}'],
    ["cells of a table", '{"table": "a", "cells": "A1:B2"}'],
    ["cells of a range", '{"range": "a", "cells": "A1:B2"}'],
    ["cells with a sheet's name", `{"sheet": "a", "cells": "${MARK}!A1:B2"}`],
    ["cells that are no text", '{"sheet": "a", "cells": 5}'],
    ["another way to show", `{"sheet": "a", "show": "${MARK}"}`],
    ["a list in a list in a list", '{"sheet": "a", "columns": [[["b"]]]}'],
    ["100,001 characters", `{"sheet": "${"a".repeat(100_000)}"}`],
  ])("with %s is refused before anything is sent, and not repeated", async (_what, text) => {
    const { kind, message } = await failure(() => readRequest(text));
    expect(kind).toBe("refused-before-send");
    expect(message).toEndWith("Nothing was sent.");
    expect(message).not.toContain(MARK);
  });

  test("500 columns are taken", () => {
    const columns = Array.from({ length: 500 }, (_, at) => `c${at}`);
    expect(readRequest(JSON.stringify({ sheet: "a", columns })).columns).toEqual(columns);
  });
});

test("brackets without an end are refused within a second, whatever stack a parser would need", () => {
  const source = path.join(import.meta.dir, "..", "..", "src", "request.ts");
  const script = `
    const { readRequest } = await import(${JSON.stringify(source)});
    try { readRequest("[".repeat(100_000)); } catch (error) { console.log(error.kind); }`;
  const run = Bun.spawnSync([process.execPath, "-e", script], { timeout: 4_000 });
  expect(run.stdout.toString().trim()).toBe("refused-before-send");
});
