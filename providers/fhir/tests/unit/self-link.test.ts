/** The comparison after an answer: a filter the server does not name among those it used is an error. */
import { expect, test } from "bun:test";
import { checkUsed, linkOf } from "../../src/self-link";

const bundle = (url?: string) => ({
  link: [{ relation: "next", url: "http://fhir.test/n" }, ...(url === undefined ? [] : [{ relation: "self", url }])],
});
const MISSING =
  "The server did not use this filter: gender. Its answer is not shown, since it holds more than was asked for.";

test("a link is found by its relation", () => {
  expect(linkOf(bundle("http://fhir.test/s"), "self")).toBe("http://fhir.test/s");
  expect(linkOf(bundle(), "self")).toBeUndefined();
  expect(linkOf({ link: [{ relation: "self", url: 5 }] }, "self")).toBeUndefined();
});

test("a filter that is not named there is an error, by its full name", () => {
  const self = "http://localhost/fhir/Patient?family=Testa&_count=50";
  expect(() => checkUsed(bundle(self), ["family"])).not.toThrow();
  expect(() => checkUsed(bundle(self), ["family", "gender"])).toThrow(MISSING);
  expect(() => checkUsed(bundle(self), ["family:exact"])).toThrow("family:exact");
  expect(() => checkUsed(bundle("http://x/fhir/Patient?_count=50"), ["gender"])).toThrow(MISSING);
  expect(() => checkUsed(bundle("http://x/fhir/Patient?gender%3Anot=male"), ["gender:not"])).not.toThrow();
});

test("a filter that stands twice has to be used twice", () => {
  const once = bundle("http://x/fhir/Observation?date=ge2026-01-01");
  const twice = bundle("http://x/fhir/Observation?date=ge2026-01-01&date=lt2026-02-01");
  expect(() => checkUsed(once, ["date", "date"])).toThrow("did not use this filter: date");
  expect(() => checkUsed(twice, ["date", "date"])).not.toThrow();
});

test("a server that names no parameter is not compared with", () => {
  for (const url of [undefined, "http://x/fhir/Patient/_search", "http://x/fhir/Patient?"]) {
    expect(() => checkUsed(bundle(url), ["gender"])).not.toThrow();
  }
});
