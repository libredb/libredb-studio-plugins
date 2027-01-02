/** The requests Studio writes for a level of the tree: that the editor takes each. */
import { expect, test } from "bun:test";
import { dicomwebSelect, dicomwebTable } from "../../src/functions";
import { describeObject, listObjects } from "../../src/objects";
import { readRequest } from "../../src/request";

const ADDRESS = "http://archive.test:80/dicom-web";
const LEVELS = listObjects().map(({ name }) => name);

test.each(LEVELS)("a click on %s reads fifty of them", (level) => {
  expect(dicomwebTable([level])).toBe(`GET /${level}?limit=50`);
  expect(readRequest(dicomwebTable([level]) ?? "", ADDRESS)).toMatchObject({ route: level, limit: 50, filters: [] });
});

test.each(LEVELS)("the filters of %s stand above it as a comment, in short lines", (level) => {
  const { columns } = describeObject([level]);
  const text = dicomwebSelect([level], columns) ?? "";
  const lines = text.split("\n");
  expect(lines[0]).toStartWith("# Filters: StudyDate, StudyTime,");
  expect(lines.at(-1)).toBe(`GET /${level}?limit=50`);
  for (const line of lines) expect(line.length).toBeLessThanOrEqual(100);
  for (const { name } of columns) expect(text).toContain(name);
  expect(readRequest(text, ADDRESS)).toMatchObject({ route: level, limit: 50, filters: [] });
});

test.each(LEVELS)("each example above %s is taken as it stands", (level) => {
  const { columns } = describeObject([level]);
  const lines = (dicomwebSelect([level], columns) ?? "").split("\n");
  const examples = lines.filter((line) => line.includes("=") && line.startsWith("# ")).map((line) => line.slice(2));
  expect(examples).toHaveLength(new Set(columns.map(({ type }) => type)).size);
  for (const example of examples) {
    expect(readRequest(`/${level}?${example}`, ADDRESS)).toMatchObject({ filters: [{ name: example.split("=")[0] }] });
  }
});

test("a name that is no level has no request", () => {
  for (const path of [[], [""], ["Studies"], ["studies?x"], ["../admin"]]) {
    expect([dicomwebTable(path), dicomwebSelect(path)]).toEqual([null, null]);
  }
  expect(dicomwebSelect(["studies"])).toBe("GET /studies?limit=50");
});
