import { describe, expect, test } from "bun:test";
import { readSource } from "../../src/source";
import { replay, scripted, VERSIONS } from "../helpers/captures";
import { DENIED, errorAnswer, table } from "../helpers/fake-server";
import { refusal } from "../helpers/runs";

describe.each(VERSIONS)("%s", (version) => {
  const { send } = replay(version);

  test("each kind has the statement the server writes for it", async () => {
    const text = async (name: string, kind: "table" | "distributed" | "percolate") =>
      (await readSource(send, [name], kind)).parts.map((part) => ("text" in part ? part.text : undefined));
    expect(await text("types", "table")).toEqual([
      expect.stringMatching(/^CREATE TABLE types \(\nid bigint,\ntitle text,/),
    ]);
    expect(await text("rules", "percolate")).toEqual([expect.stringContaining("type='pq'")]);
    expect(await text("every", "distributed")).toEqual([
      "CREATE TABLE every type='distributed' local='types' local='1st'",
    ]);
  });

  test("a table that is gone is told as one, and not as a mistake in a statement", async () => {
    expect(await refusal(readSource(send, ["missing"], "table"))).toMatchObject({
      kind: "query",
      message: "There is no table missing.",
    });
  });
});

const COLUMNS = ["Table", "Create Table"];

test("a text longer than Studio takes is cut, and says so", async () => {
  const { send } = scripted(() => table(COLUMNS, [["t", "x".repeat(1_200_000)]]));
  const { parts } = await readSource(send, ["t"], "table");
  const [part] = parts;
  if (part === undefined || !("text" in part)) throw new Error("no text");
  expect(part.truncated).toBeDefined();
  expect(part.text.length).toBeLessThan(1_200_000);
});

test("another refusal keeps the server's own sentence", async () => {
  const { send } = scripted(() => errorAnswer("table t is busy", 500));
  expect(await refusal(readSource(send, ["t"], "table"))).toMatchObject({ kind: "query", message: "table t is busy." });
});

test("no right to it is told as one, and an answer of another form is no source", async () => {
  expect((await refusal(readSource(scripted(() => DENIED).send, ["t"], "table"))).kind).toBe("permission");
  for (const rows of [
    [],
    [
      ["t", "a"],
      ["u", "b"],
    ],
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    expect((await refusal(readSource(scripted(() => table(COLUMNS, rows)).send, ["t"], "table"))).kind).toBe(
      "connection",
    );
  }
});
