/** What the server's codes and words become: the kind of each failure, its place, and words without the password. */
import { describe, expect, test } from "bun:test";
import { marked, newMark } from "../../src/mark";
import { exceptionOf, noTableModel, refusalOf } from "../../src/refusals";
import { ThriftException } from "../../src/thrift";
import { refusals, VERSIONS } from "../helpers/captures";

const SECRET = ["s3cret"];
const told = (code: number, message = "Something is wrong") => refusalOf({ code, message }, SECRET);

describe("the failure of a statement", () => {
  test.each([
    [715, "cancelled", "Somebody ended the statement on the server."],
    [720, "timeout", "The statement took longer than its time, and the server ended it."],
    [600, "query", "The server is read-only at the moment, so it takes no write."],
    [803, "permission", "Something is wrong (code 803)"],
    [801, "query", "Something is wrong (code 801)"],
    [701, "query", "Something is wrong (code 701)"],
  ] as const)("under code %i is of the kind %s", (code, kind, message) => {
    expect(told(code)).toMatchObject({ kind, message, code });
  });

  test("is told in the words of each version, whose places are read and which hold no mark", () => {
    for (const dialect of ["tree", "table"] as const) {
      for (const version of VERSIONS[dialect]) {
        const refused = refusals(version, dialect);
        expect(refused.length).toBeGreaterThan(5);
        for (const { sql, code, message } of refused) {
          const failure = refusalOf({ code, message }, SECRET);
          expect([sql, failure.kind]).toEqual([sql, "query"]);
          expect(failure.message).toEndWith(`(code ${code})`);
          expect([sql, failure.place?.line]).toEqual([sql, code === 700 ? 1 : undefined]);
        }
      }
    }
  });

  test("whose time was over is known by the words of the older line too, and not by its code alone", () => {
    const words = "DriverTask 20260101_000000_00001_1.1.0.0 is aborted by timeout";
    for (const code of [301, 305]) expect(told(code, words)).toMatchObject({ kind: "timeout", code: 720 });
    expect(told(301)).toMatchObject({ kind: "query", code: 301 });
    expect(told(701, words)).toMatchObject({ kind: "query" });
  });

  test("has its place from the server's sentence, which stands before what it repeats of the text", () => {
    expect(told(700, "line 2:16: mismatched input 's'").place).toEqual({ line: 2, column: 16 });
    expect(told(700, "Error occurred while parsing SQL to physical plan: line 1:7 no viable").place).toEqual({
      line: 1,
      column: 7,
    });
    expect(told(701, "line 2:16: no such column").place).toBeUndefined();
    expect(told(700, `${"x".repeat(300)} line 2:16: y`).place).toBeUndefined();
  });

  test("quotes no password, no long text and no empty one", () => {
    expect(told(701, "bad s3cret here").message).not.toContain("s3cret");
    expect(told(701, "x".repeat(70_000)).message).toBe(
      "(the server's text is longer than 64 KiB and is not shown) (code 701)",
    );
    expect(told(701, "x".repeat(60_000)).message.length).toBeLessThan(2_100);
    expect(told(701, "  ").message).toBe("The server refused it without a word (code 701)");
    expect(exceptionOf(new ThriftException("lost s3cret", 6), SECRET).message).not.toContain("s3cret");
  });
});

test("a statement the server repeats is quoted without the mark of its run", () => {
  const message = `Exception in "${marked("select nofunc(a)", newMark())}". No such function`;
  expect(told(701, message).message).toBe('Exception in "select nofunc(a)". No such function (code 701)');
});

test("a server without the table model is named with its version where that is known", () => {
  expect(noTableModel("1.3.7").message).toBe(
    "This server is IoTDB 1.3.7, which has no table model. Use the connection type Apache IoTDB.",
  );
});
