/** The requests Studio writes for a kind of the tree: that the editor takes each. */
import { expect, test } from "bun:test";
import { fhirSelect, fhirTable } from "../../src/functions";
import { describeObject } from "../../src/objects";
import { readRequest } from "../../src/request";
import { described } from "../helpers/descriptions";

const DESCRIPTION = described();
const ADDRESSES = { basePath: "/fhir", address: "http://fhir.test/fhir", stated: undefined };
const FIFTY = { reads: "search", kind: "Patient", limit: 50, pairs: [] };

test("a click reads fifty records", () => {
  expect(fhirTable(["Patient"])).toBe("GET Patient?_count=50");
  expect(readRequest(fhirTable(["Patient"]) ?? "", DESCRIPTION, ADDRESSES)).toMatchObject(FIFTY);
});

test("the filters of the kind stand above it as a comment, in short lines", () => {
  const text = fhirSelect(["Patient"], describeObject(["Patient"], DESCRIPTION).columns) ?? "";
  expect(text).toStartWith("# Filters: _id (token), _lastUpdated (date),");
  expect(text).toEndWith("\nGET Patient?_count=50");
  for (const line of text.split("\n")) expect(line.length).toBeLessThanOrEqual(100);
  expect(text).toContain("birthdate (date)");
  expect(readRequest(text, DESCRIPTION, ADDRESSES)).toMatchObject(FIFTY);
});

test("forty are named at most", () => {
  const many = Array.from({ length: 50 }, (_, at) => ({ name: `f${at}`, type: "token" }));
  expect(fhirSelect(["Patient"], many)?.match(/\(token\)/g)).toHaveLength(40);
  expect(fhirSelect(["Patient"], many.slice(0, 1))).toBe("# Filters: f0 (token)\nGET Patient?_count=50");
  expect(fhirSelect(["Patient"])).toBe("GET Patient?_count=50");
});

test("a name that is no kind has no request", () => {
  for (const path of [[], [""], ["patient"], ["Patient?x"], ["../admin"]]) {
    expect([fhirTable(path), fhirSelect(path)]).toEqual([null, null]);
  }
});
