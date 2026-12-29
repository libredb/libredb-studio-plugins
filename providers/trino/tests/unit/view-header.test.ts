/** The header of a view's text: which view it names, and whose rights it says the view runs with. */
import { describe, expect, test } from "bun:test";
import { readViewHeader } from "../../src/view-header";

const read = (text: string) => readViewHeader(text, ["CREATE", "VIEW"]);

describe("the header of a view", () => {
  test.each<[string, string[], "DEFINER" | "INVOKER" | undefined]>([
    ["CREATE VIEW c.s.v SECURITY DEFINER AS SELECT 1", ["c", "s", "v"], "DEFINER"],
    ["create view C.S.V security invoker as select 1", ["c", "s", "v"], "INVOKER"],
    ["CREATE VIEW c.s.v AS SELECT 1", ["c", "s", "v"], undefined],
    ['CREATE VIEW "a.b"."S "" x"."as" AS SELECT 1', ["a.b", 's " x', "as"], undefined],
    ["CREATE/* x */VIEW--\n c /**/ . s\n.\tv/*+ y */SECURITY--\rINVOKER/**/AS(SELECT 1)", ["c", "s", "v"], "INVOKER"],
    ["CREATE VIEW c.s.v /* SECURITY DEFINER */ AS SELECT 1", ["c", "s", "v"], undefined],
    ["CREATE VIEW c.s.security SECURITY DEFINER AS SELECT 1", ["c", "s", "security"], "DEFINER"],
  ])("is read from %s", (text, names, security) => {
    expect(read(text)).toEqual({ names, security });
  });

  test.each([
    [""],
    ["CREATE"],
    ["CREATE OR REPLACE VIEW c.s.v AS SELECT 1"],
    ["CREATE TABLE c.s.v AS SELECT 1"],
    ["CREATE VIEW s.v AS SELECT 1"],
    ["CREATE VIEW c.s.v.w AS SELECT 1"],
    ["CREATE VIEW c.s. AS SELECT 1"],
    ["CREATE VIEW c.s.'v' AS SELECT 1"],
    ['CREATE VIEW c.s."v AS SELECT 1'],
    ["CREATE VIEW c.s.v SECURITY AS SELECT 1"],
    ["CREATE VIEW c.s.v SECURITY OWNER AS SELECT 1"],
    ["CREATE VIEW c.s.v (a) AS SELECT 1"],
    ["CREATE VIEW c.s.v /* AS SELECT 1"],
  ])("is none in %s", (text) => {
    expect(read(text)).toBeNull();
  });

  test.each([" ", "/", "*", "-", "\n", '"', "'", "`", "a", ".", "/*", "/**/", "--\n", "\u00e9", "$"])(
    "is looked for in a megabyte of %j at once",
    (piece) => {
      const started = performance.now();
      const run = piece.repeat(1_000_000 / piece.length);
      for (const text of [run, `CREATE ${run}`, `CREATE VIEW ${run}`, `CREATE VIEW c.s.v ${run}`]) read(text);
      expect(performance.now() - started).toBeLessThan(1500);
    },
  );
});
