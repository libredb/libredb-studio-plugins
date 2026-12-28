/** The text of a statement as it is sent. */
import { expect, test } from "bun:test";
import { sentText } from "../../src/statement";

test.each([
  ["SELECT 1;", "SELECT 1"],
  ["\n  SELECT 1 ; -- done\n", "\n  SELECT 1"],
  ["SELECT 1;;", "SELECT 1"],
  ["SELECT 1 -- c", "SELECT 1 -- c"],
  ["SELECT ';' /* ; */", "SELECT ';' /* ; */"],
  ["SELECT 1; SELECT 2;", "SELECT 1; SELECT 2;"],
])("%j is sent as %j", (written, sent) => {
  expect(sentText("hive", written)).toBe(sent);
  expect(sentText("impala", written)).toBe(sent);
});

test.each(["", " ;", "/* a */ -- b"])("%j holds no statement", (text) => {
  expect(() => sentText("hive", text)).toThrow("There is no statement in this text. Nothing was sent.");
});

test("an administration command is refused behind every comment, on both engines", () => {
  for (const engine of ["hive", "impala"] as const) {
    for (const front of ["", " \n", "/* a */", "-- a\n", "/* a */ -- b\r\n "]) {
      expect(() => sentText(engine, `${front}:shutdown()`)).toThrow("administration commands");
    }
  }
  expect(sentText("impala", "SELECT ':shutdown()'")).toBe("SELECT ':shutdown()'");
});
