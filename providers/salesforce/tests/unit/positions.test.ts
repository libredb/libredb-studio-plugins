/** What is held of the last results, and what is let go. */
import { expect, test } from "bun:test";
import { createPositions, type Position } from "../../src/positions";

const MIB = 1_048_576;
const position = (statement: string, bytes = 10): Position => ({
  statement,
  from: 200,
  records: ["{}", "{}"],
  next: "x",
  bytes,
});

test("a row is found in the batch that holds it or ends before it", () => {
  const positions = createPositions();
  positions.keep(position("a"));
  for (const offset of [200, 201, 202]) expect(positions.find("a", offset).from).toBe(200);
  for (const offset of [199, 203]) expect(() => positions.find("a", offset)).toThrow("can no longer be continued");
  expect(() => positions.find("b", 200)).toThrow("can no longer be continued");
});

test("8 MiB are held together, the newest whatever its size", () => {
  const positions = createPositions();
  positions.keep(position("a", 5 * MIB));
  positions.keep(position("b", 3 * MIB));
  expect(positions.find("a", 200).bytes).toBe(5 * MIB);
  positions.keep(position("c", 1));
  expect(() => positions.find("a", 200)).toThrow();
  positions.keep(position("d", 30 * MIB));
  expect(positions.find("d", 200).bytes).toBe(30 * MIB);
  expect(() => positions.find("b", 200)).toThrow();
});

test("a result is held once, and dropped alone", () => {
  const positions = createPositions();
  for (let each = 0; each < 6; each += 1) positions.keep(position("a"));
  positions.keep(position("b"));
  positions.drop("a");
  expect(() => positions.find("a", 200)).toThrow();
  expect(positions.find("b", 200).statement).toBe("b");
});
