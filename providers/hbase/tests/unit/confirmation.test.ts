import { describe, expect, test } from "bun:test";
import { readCommand } from "../../src/command";
import { hbaseConfirmation } from "../../src/confirmation";

const wholeRow = (row: string) => {
  const reading = hbaseConfirmation(`deleteall 't', ${row}`);
  if (reading.kind !== "operations") throw new Error("expected operations");
  return reading.typed;
};

test("a put and a deleteall of one column ask plainly", () => {
  expect(hbaseConfirmation("put 't', 'r', 'd:q', 'v'")).toEqual({ kind: "operations", operations: ["put"] });
  for (const column of ["d:q", "d:"]) {
    expect(hbaseConfirmation(`deleteall 't', 'r', '${column}'`)).toEqual({
      kind: "operations",
      operations: ["deleteall"],
    });
  }
});

describe("a deleteall of a whole row", () => {
  test("asks for the row, where it is drawn as it is typed", () => {
    for (const row of ["r", "user#1/a,b", "a b c", "漢字"])
      expect(wholeRow(`'${row}'`)).toEqual({ type: "text", text: row });
    expect(wholeRow(`'${"r".repeat(256)}'`)).toEqual({ type: "text", text: "r".repeat(256) });
  });
  test("names a row of other bytes with them, and asks for the connection's name", () => {
    for (const [row, shown] of [
      [`"\\x00\\xFF"`, `"\\x00\\xFF"`],
      [`' r'`, `" r"`],
      [`'r '`, `"r "`],
      [`'a  b'`, `"a  b"`],
      [`"a\\xC2\\xA0b"`, `"a\\xC2\\xA0b"`],
      [`"\\xE3\\x85\\xA4"`, `"\\xE3\\x85\\xA4"`],
    ] as const) {
      expect(wholeRow(row)).toEqual({
        type: "connection-name",
        targets: [`the whole row ${shown}, with every column and version`],
      });
    }
  });
  test("shows a long row by its ends and its length", () => {
    expect(wholeRow(`'a${"r".repeat(2_000)}z'`)).toEqual({
      type: "connection-name",
      targets: [
        `the whole row a${"r".repeat(499)} ... ${"r".repeat(499)}z (2,002 bytes), with every column and version`,
      ],
    });
    const cut = wholeRow(`'a${"\u{1F600}".repeat(600)}a'`) as { readonly targets: readonly string[] };
    expect(cut.targets[0]?.isWellFormed()).toBe(true);
    const typed = wholeRow(`'${"r".repeat(257)}'`);
    expect(typed).toMatchObject({ type: "connection-name" });
  });
});

test("a deleteall of a family names it with its row", () => {
  expect(hbaseConfirmation("deleteall 't', 'r', 'd'")).toEqual({
    kind: "operations",
    operations: ["deleteall"],
    typed: { type: "connection-name", targets: ["every column of the family d in the row r, with every version"] },
  });
});

test("a read asks nothing, and what the run refuses is refused with its words", () => {
  for (const text of ["scan 't'", "get 't', 'r'", "list", "describe 't'"]) {
    expect(hbaseConfirmation(text)).toEqual({ kind: "operations", operations: [] });
  }
  for (const text of ["", "delete 't', 'r', 'd:q'", "put 't'", "deleteall 'hbase:meta', 'r'", "scan 't'; put 't'"]) {
    const command = readCommand(text);
    if (!("refusal" in command)) throw new Error("expected a refusal");
    expect(hbaseConfirmation(text)).toEqual({ kind: "refusal", sentence: command.refusal });
  }
});

test("a write on a read-only connection is refused, and no read is", () => {
  const readOnly = { readOnly: true } as never;
  expect(hbaseConfirmation("put 't', 'r', 'd:q', 'v'", readOnly)).toMatchObject({ kind: "refusal" });
  expect(hbaseConfirmation("deleteall 't', 'r'", readOnly)).toMatchObject({ kind: "refusal" });
  expect(hbaseConfirmation("scan 't'", readOnly)).toEqual({ kind: "operations", operations: [] });
});
