/** The tree of an archive: three levels, each with its filters. */
import { expect, test } from "bun:test";
import { FILTERS } from "../../src/filters";
import { countObjects, describeObject, describeObjects, listObjects } from "../../src/objects";

test("the three levels are listed, counted and described", () => {
  const names = listObjects().map(({ name }) => name);
  expect(names).toEqual(["studies", "series", "instances"]);
  expect(countObjects()).toEqual({ level: { count: 3 } });
  expect(describeObjects()).toEqual({ details: names.map((name) => describeObject([name])) });
  expect(describeObjects(200).truncated).toBeUndefined();
  expect(describeObjects(2)).toMatchObject({ details: { length: 2 }, truncated: { limit: 2 } });
});

test("the columns of a level are its filters, and what each takes", () => {
  const { columns } = describeObject(["studies"]);
  expect(columns.map(({ name }) => name)).toEqual(FILTERS.studies.map(({ word }) => word));
  expect(columns[0]).toEqual({
    name: "StudyDate",
    type: "date",
    nullable: true,
    isPrimary: false,
    projectable: false,
  });
  expect(new Set(describeObject(["instances"]).columns.map(({ type }) => type))).toEqual(
    new Set(["date", "time", "text", "name", "code", "UID", "number"]),
  );
});

test("another path is no level", () => {
  for (const path of [[], ["patients"], ["studies", "1.2"], ["constructor"]]) {
    expect(() => describeObject(path)).toThrow("An archive has no level ");
  }
});
