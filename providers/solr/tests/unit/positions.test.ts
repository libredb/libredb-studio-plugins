/** The pages a session holds. */
import { expect, test } from "bun:test";
import { createPositions, type Position } from "../../src/positions";
import { numbered } from "../helpers/paged-collection";

const MIB = 1_048_576;
const position = (statement: string, from = 0, more: Partial<Position> = {}): Position => ({
  statement,
  key: "id",
  from,
  docs: numbered(10),
  highlighting: undefined,
  next: "m",
  most: 500,
  bytes: 10,
  ...more,
});

test("a page is found by its statement, for a row it holds or ends before", () => {
  const positions = createPositions();
  positions.keep(position("a", 100));
  for (const offset of [100, 105, 110]) expect(positions.find("a", offset).from).toBe(100);
  for (const offset of [99, 111]) expect(() => positions.find("a", offset)).toThrow("can no longer be continued");
  expect(() => positions.find("b", 100)).toThrow("Run the statement again");
  positions.keep(position("a", 200));
  expect(() => positions.find("a", 100)).toThrow();
  positions.drop("a");
  expect(() => positions.find("a", 200)).toThrow();
});

test("four are held, the newest of them", () => {
  const positions = createPositions();
  for (const statement of ["a", "b", "c", "d", "e"]) positions.keep(position(statement));
  expect(() => positions.find("a", 0)).toThrow();
  for (const statement of ["b", "c", "d", "e"]) expect(positions.find(statement, 0).statement).toBe(statement);
});

test("8 MiB are held together, and the newest whatever its size", () => {
  const positions = createPositions();
  positions.keep(position("a", 0, { bytes: 5 * MIB }));
  positions.keep(position("b", 0, { bytes: 3 * MIB }));
  expect(positions.find("a", 0)).toBeDefined();
  positions.keep(position("c", 0, { bytes: 1 }));
  expect(() => positions.find("a", 0)).toThrow();
  positions.keep(position("d", 0, { bytes: 20 * MIB }));
  expect(positions.find("d", 0)).toBeDefined();
  expect(() => positions.find("c", 0)).toThrow();
});
