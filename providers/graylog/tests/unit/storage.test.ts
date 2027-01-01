/** The state of the storage, and that asking for it never ends a read. */
import { expect, test } from "bun:test";
import { readStorage, storageWord } from "../../src/storage";
import { GREEN, RED, refused, scripted } from "../helpers/scripted";

const word = (storage: unknown) => storageWord(scripted({ storage }).send);

test("red is said, and a copy that is missing is not", async () => {
  expect(await word(RED)).toBe("red");
  expect(await word(GREEN)).toBeUndefined();
  expect(await word({ ...RED, status: "yellow" })).toBeUndefined();
});

test("one that is refused, late or another thing is not known", async () => {
  const late = new Error("late");
  for (const storage of [refused(403, "storage"), refused(404, "storage"), late, {}, [], { status: "blue" }, null]) {
    // oxlint-disable-next-line no-await-in-loop -- one state at a time, so a failure names it.
    expect([storage, await word(storage)]).toEqual([storage, "unknown"]);
  }
});

test("the parts without a place are a number, or not told", async () => {
  expect(await readStorage(scripted({ storage: RED }).send)).toEqual({ status: "red", unassigned: 1 });
  expect(await readStorage(scripted({ storage: { status: "green" } }).send)).toEqual({
    status: "green",
    unassigned: undefined,
  });
  await expect(readStorage(scripted({ storage: {} }).send)).rejects.toThrow("not one of Graylog");
});
