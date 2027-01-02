/** The closed table of requests: nothing but reads, and no path but one of a UID in its own form. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DICOMWEB_ROUTES, isUid, pathOf, queryOf, type RouteName } from "../../src/routes";

const LONGEST = `1.2.${"3".repeat(60)}`;

test("every request to an archive is a GET, and the client names no method of its own", () => {
  const routes = Object.values(DICOMWEB_ROUTES);
  expect(routes).toHaveLength(9);
  expect(new Set(routes.map(({ method }) => method))).toEqual(new Set(["GET"]));
  expect(Object.isFrozen(DICOMWEB_ROUTES)).toBe(true);
  const client = readFileSync(join(import.meta.dir, "../../src/client.ts"), "utf8");
  expect(client).not.toMatch(/["'`](?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)["'`]/);
  expect(client.match(/method:/g)).toHaveLength(2);
});

test("each route has its path", () => {
  const uids = { study: "1.2", series: "1.3", instance: "1.4" };
  const paths = Object.keys(DICOMWEB_ROUTES).map((route) => pathOf({ route: route as RouteName, uids }));
  expect(paths).toEqual([
    "/studies",
    "/series",
    "/instances",
    "/studies/1.2/series",
    "/studies/1.2/instances",
    "/studies/1.2/series/1.3/instances",
    "/studies/1.2/metadata",
    "/studies/1.2/series/1.3/metadata",
    "/studies/1.2/series/1.3/instances/1.4/metadata",
  ]);
});

describe("a UID", () => {
  test.each(["1.2", "0.0", "2.25.0", "1.2.840.113619.2.55.3", LONGEST])("%s is one", (uid) => {
    expect(isUid(uid)).toBe(true);
  });

  test.each([
    "",
    "1",
    "1.",
    ".1",
    "1..2",
    "01.2",
    "1.02",
    "1.2/3",
    "..",
    "1.2%2F",
    "1.2 ",
    "a.b",
    "1.2\n",
    `${LONGEST}1`,
  ])("%p is none, and gets into no path", (uid) => {
    expect(isUid(uid)).toBe(false);
    expect(() => pathOf({ route: "studyMetadata", uids: { study: uid } })).toThrow("without the UID of its study");
  });

  test("that is left out is no path either", () => {
    expect(() => pathOf({ route: "seriesMetadata", uids: { study: "1.2" } })).toThrow("without the UID of its series");
  });
});

test("a value is escaped but for the comma of a list", () => {
  expect(
    queryOf([
      ["ModalitiesInStudy", "CT,MR"],
      ["PatientName", "Örnek^A & B=C?*#/+%"],
      ["limit", "2"],
    ]),
  ).toBe("ModalitiesInStudy=CT,MR&PatientName=%C3%96rnek%5EA%20%26%20B%3DC%3F*%23%2F%2B%25&limit=2");
});
