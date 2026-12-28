/** The child's copy of the confinement rule answers as the module's own does (src/confine.ts). */
import { expect, test } from "bun:test";
import { authorizeConfined, CHILD_AUTHORIZE_CONFINED } from "../../src/confine";

const childRule = new Function(`${CHILD_AUTHORIZE_CONFINED}\nreturn authorizeConfined;`)() as typeof authorizeConfined;
const FIRST = [null, "", ":memory:", ":MEMORY:", " ", "file::memory:", "/srv/other.db", "temp_store_directory"];
const MORE = ["DATA_STORE_DIRECTORY", "temp_store", "journal_mode", "main"];

test("the child's rule and the module's answer alike for every action SQLite asks about", () => {
  // SQLite's action codes run from 0 (SQLITE_COPY) to 33 (SQLITE_RECURSIVE).
  for (let action = 0; action <= 40; action++) {
    for (const first of [...FIRST, ...MORE]) {
      expect([action, first, childRule(action, first)]).toEqual([action, first, authorizeConfined(action, first)]);
    }
  }
});

test("only an attached file and a directory PRAGMA are refused", () => {
  const refused = (action: number) => [...FIRST, ...MORE].filter((first) => authorizeConfined(action, first) === 1);
  expect(refused(24)).toEqual([...FIRST, ...MORE].filter((first) => first !== "" && first !== ":memory:"));
  expect(refused(19)).toEqual(["temp_store_directory", "DATA_STORE_DIRECTORY"]);
  expect(refused(20)).toEqual([]);
});
