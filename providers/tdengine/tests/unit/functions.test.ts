/** Every function of the four servers whose lists are kept here is either a read or left out for a reason that is told. */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { namesOf } from "../../src/functions";

const DIRECTORY = join(import.meta.dir, "..", "fixtures", "functions");
const LISTED = new Map(
  readdirSync(DIRECTORY).map((file) => [
    file.slice(0, -4),
    readFileSync(join(DIRECTORY, file), "utf8").trim().split("\n"),
  ]),
);
const ALL = new Set([...LISTED.values()].flat());

/** What is no plain read: these ask a service beside the server, change the state of its process or make a secret. */
const LEFT_OUT = [
  ...["anomalycheck", "dtw", "dtw_path", "forecast", "imputation", "tlcc"],
  "rand",
  ...["generate_totp_code", "generate_totp_secret"],
];

test("the lists are read", () => {
  expect([...LISTED.keys()].sort()).toEqual(["3.3.8.8", "3.4.0.0", "3.4.3.9", "3.4.4.2"]);
  expect(LISTED.get("3.4.4.2")!.length).toBeGreaterThan(280);
});

test("a name is a read, one of the server's own inside, or left out by name", () => {
  for (const [version, listed] of LISTED) {
    const { reads } = namesOf(version);
    const rest = listed.filter((name) => !reads.has(name) && !name.startsWith("_"));
    expect(rest).toEqual(listed.filter((name) => LEFT_OUT.includes(name)));
  }
  expect(LEFT_OUT.filter((name) => !ALL.has(name))).toEqual([]);
});

test("a read is a function of the very server it is sent to, and none of the inside", () => {
  for (const [version, listed] of LISTED) {
    const strange = [...namesOf(version).reads].filter((name) => !listed.includes(name) || name.startsWith("_"));
    expect([version, ...strange]).toEqual([version]);
  }
});

test("a word of the grammar is not also a function the lists leave out", () => {
  expect([...namesOf("3.4.4.2").grammar].filter((word) => LEFT_OUT.includes(word.toLowerCase()))).toEqual([]);
});
