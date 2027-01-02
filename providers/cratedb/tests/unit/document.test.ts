/** What the package's document states that a program can hold it to: its pattern for masking, and its numbers. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const DOCUMENT = readFileSync(path.join(import.meta.dir, "../../docs/cratedb.md"), "utf8");

test("the pattern for masking reaches a column and a member of its name, and no other", () => {
  const block = /```text\n(.+)\n```/.exec(DOCUMENT.split("\n## Masking\n")[1] ?? "")?.[1];
  // Studio holds a pattern against the whole name of a column, in any case.
  const pattern = new RegExp(`^(?:${block})$`, "i");
  const names = ["email", "d['email']", "d['a']['Email']", "emails", "d['emails']", "d['email']['x']", "d", "no_email"];
  expect(names.filter((name) => pattern.test(name))).toEqual(["email", "d['email']", "d['a']['Email']"]);
});
