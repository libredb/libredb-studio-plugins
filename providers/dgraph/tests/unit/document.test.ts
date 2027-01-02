/** What the package's document states that a program can hold it to: its pattern for masking, and its queries. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { readText } from "../../src/reading";

const DOCUMENT = readFileSync(path.join(import.meta.dir, "../../docs/dgraph.md"), "utf8");
/** The block of text under the heading `title`. */
const blockOf = (title: string): string =>
  /```text\n([\s\S]+?)\n```/.exec(DOCUMENT.split(`\n## ${title}\n`)[1]?.split("\n## ")[0] ?? "")?.[1] ?? "";

test("the pattern for masking reaches a field under each name Dgraph may give it, and no other", () => {
  // Studio holds a pattern against the whole name of a column, in any case.
  const pattern = new RegExp(`^${blockOf("Masking")}$`, "i");
  const names = [
    "email",
    "User.email",
    "email@en",
    "User.email@en",
    "emails",
    "User.email_sent",
    "friend",
    "User.mail",
  ];
  expect(names.filter((name) => pattern.test(name))).toEqual(["email", "User.email", "email@en", "User.email@en"]);
});

test("the query of the document has two blocks, and its order is bounded", () => {
  expect(readText(blockOf("Queries"))).toMatchObject({ blocks: 2, opensOrder: false, names: ["age", "name", "title"] });
});
