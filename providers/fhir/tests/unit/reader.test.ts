/**
 * From answer to answer: that each row is one that was asked for, that none comes twice or is left out without a word,
 * and that a read ends.
 */
import { describe, expect, test } from "bun:test";
import type { JsonObject } from "../../src/answer";
import { type Reader, readerOf } from "../../src/reader";
import { readRequest } from "../../src/request";
import { searchset } from "../helpers/bundles";
import { described } from "../helpers/descriptions";
import { scripted, type Scripted, tooLarge } from "../helpers/scripted";

const ADDRESSES = { basePath: "/fhir", address: "http://fhir.test/fhir", stated: undefined };
const DESCRIPTION = described();
const next = (place: number | string) => `http://fhir.test/fhir?_getpages=${place}`;
const upTo = (from: number, to: number) => Array.from({ length: to - from }, (_, at) => from + at);
const SEVERAL =
  "These rows were read in more than one answer. A record that changed on the server meanwhile may be missing or come twice.";

function reading(text: string, ...answers: readonly unknown[]): Scripted & { readonly reader: Reader } {
  const script = scripted(...answers);
  const context = { addresses: ADDRESSES, quotes: (said: string) => said };
  return { ...script, reader: readerOf(script.send, readRequest(text, DESCRIPTION, ADDRESSES), context) };
}

/** Every row to the end, by its kind and id, and everything that was said. */
async function drained(reader: Reader, count = 500) {
  const rows: JsonObject[] = [];
  const said: string[] = [];
  while (!reader.ended) {
    // oxlint-disable-next-line no-await-in-loop -- each answer leads to the next.
    rows.push(...(await reader.next(count)).rows);
    said.push(...reader.said());
  }
  return { rows, ids: rows.map(({ id }) => id), said };
}

describe("a search", () => {
  test("goes on over the server's link to its end, each row once", async () => {
    const answers = [
      searchset({ ids: [1, 2], next: next(1) }),
      searchset({ ids: [3, 4], next: next(2) }),
      searchset({ ids: [5] }),
    ];
    const { reader, forms } = reading("Patient?gender=male", ...answers);
    expect(await drained(reader)).toMatchObject({ ids: ["1", "2", "3", "4", "5"], said: [SEVERAL] });
    expect(forms()).toEqual(["gender=male&_count=500", "?_getpages=1", "?_getpages=2"]);
    expect(reader.whole).toBe(true);
  });

  test("asks for no more records than the page or the text takes", async () => {
    for (const [text, count, asked] of [
      ["Patient", 20, 20],
      ["Patient", 5_000, 501],
      ["Patient?_count=7", 500, 7],
      ["Patient?_count=900", 5_000, 501],
    ] as const) {
      const { reader, forms } = reading(text, searchset());
      // oxlint-disable-next-line no-await-in-loop -- one search after another.
      await reader.next(count);
      expect(forms()).toEqual([`_count=${asked}`]);
    }
  });

  test("goes on behind a page that is short or empty, where there is a link", async () => {
    const { reader } = reading(
      "Patient",
      searchset({ ids: [1], next: next(1) }),
      searchset({ next: next(2) }),
      searchset({ ids: [2] }),
    );
    expect((await drained(reader)).ids).toEqual(["1", "2"]);
  });

  test("ends with an error where only empty pages come, or the same link twice", async () => {
    const empty = upTo(1, 30).map((place) => searchset({ next: next(place) }));
    const nothing = reading("Patient", ...empty);
    await expect(drained(nothing.reader)).rejects.toThrow("The server gave 20 pages in a row without a record.");
    expect(nothing.asked).toHaveLength(20);
    const same = reading("Patient", searchset({ ids: [1], next: next(1) }), searchset({ ids: [2], next: next(1) }));
    await expect(drained(same.reader)).rejects.toThrow("leads back to a page that was read");
  });

  test.each([1, 2, 3, 5, 9])("ends with an error where the links lead in a circle of %d pages", async (length) => {
    const answers = upTo(0, 60).map((at) =>
      searchset({ ids: [at], next: next(at < 4 ? `a${at}` : (at - 4) % length) }),
    );
    const { reader, asked } = reading("Patient", ...answers);
    await expect(drained(reader)).rejects.toThrow("leads back to a page that was read");
    expect(asked.length).toBeLessThan(4 * (4 + length));
  });

  test("ends with an error in such a circle where each page of the host has one answer", async () => {
    const answers = upTo(0, 20).map((at) => searchset({ ids: [at], next: next(at % 3) }));
    const { reader, send, asked } = reading("Patient", ...answers);
    const goOn = async (from: Reader): Promise<void> => {
      await from.next(500);
      return goOn(from.onward(send));
    };
    await expect(goOn(reader)).rejects.toThrow("leads back to a page that was read");
    expect(asked).toHaveLength(7);
  });

  test("a link out of the base path is not followed, and nothing of its answer is shown", async () => {
    const { reader, asked } = reading("Patient", searchset({ ids: [1], next: "http://fhir.test/admin?x=1" }));
    await expect(reader.next(10)).rejects.toThrow("leads out of the base path");
    expect(asked).toHaveLength(1);
  });

  test("a read that failed is asked for again as it was", async () => {
    const gone = new Error("gone");
    const { reader, forms } = reading("Patient", searchset({ ids: [1], next: next(1) }), gone, searchset({ ids: [2] }));
    await reader.next(10);
    await expect(reader.next(10)).rejects.toBe(gone);
    expect((await drained(reader)).ids).toEqual(["2"]);
    expect(forms().slice(1)).toEqual(["?_getpages=1", "?_getpages=1"]);
  });
});

describe("the limit of the text", () => {
  test("counts matches and cuts what the server gives beyond it", async () => {
    const first = searchset({ ids: [1, 2], next: next(1) });
    const { reader, asked } = reading("Patient?_count=3", first, searchset({ ids: [3, 4], next: next(2) }));
    const { ids, said } = await drained(reader);
    expect(ids).toEqual(["1", "2", "3"]);
    expect(said).toEqual([SEVERAL, "The first 3 matches, as _count says. More follow: raise it or take it out."]);
    expect(asked).toHaveLength(2);
  });

  test.each([
    ["a further page", searchset({ ids: [1], next: next(1) }), true],
    ["a larger total", searchset({ ids: [1], total: 9 }), true],
    ["a match beyond it", searchset({ ids: [1, 2] }), true],
    ["nothing more", searchset({ ids: [1], total: 1 }), false],
  ])("with %s says whether more follow", async (_what, answer, more) => {
    const { said } = await drained(reading("Patient?_count=1", answer).reader);
    expect(said).toEqual(more ? ["The first match, as _count says. More follow: raise it or take it out."] : []);
  });

  test("leaves the included records of its answer", async () => {
    const answer = searchset({ ids: [1, 2], included: ["Organization/o1"] });
    const { ids } = await drained(reading("Patient?_count=1&_include=Patient:organization", answer).reader);
    expect(ids).toEqual(["1", "o1"]);
  });
});

describe("included records", () => {
  const TEXT = "Patient?_include=Patient:organization";

  test("come once, though each page has them again", async () => {
    const answers = [
      searchset({ ids: [1], included: ["Organization/o1"], next: next(1) }),
      searchset({ ids: [2], included: ["Organization/o1", "Organization/o2"] }),
    ];
    const { rows } = await drained(reading(TEXT, ...answers).reader);
    expect(rows.map(({ id, _searchMode: mode }) => [id, mode])).toEqual([
      ["1", undefined],
      ["o1", "include"],
      ["2", undefined],
      ["o2", "include"],
    ]);
  });

  test("do not count as matches against the server's total", async () => {
    const { said } = await drained(
      reading(TEXT, searchset({ ids: [1], included: ["Organization/o1"], total: 2 })).reader,
    );
    expect(said).toEqual(["The server states 2 matches and gave 1, with no further page. Some are missing here."]);
  });

  test("of an answer that failed are not taken as shown", async () => {
    const bad = searchset({
      included: ["Organization/o1"],
      entries: [{ resource: { resourceType: "Basic" }, search: { mode: "match" } }],
      next: next(2),
    });
    const good = searchset({ ids: [2], included: ["Organization/o1"] });
    const { reader } = reading(TEXT, searchset({ ids: [1], next: next(1) }), bad, good);
    await reader.next(10);
    await expect(reader.next(10)).rejects.toThrow("of a kind that was not asked for");
    expect((await drained(reader)).ids).toEqual(["2", "o1"]);
  });
});

describe("an answer that is not one to the search", () => {
  const match = (resource: object, mode?: string) => ({
    resource,
    ...(mode === undefined ? {} : { search: { mode } }),
  });
  const WRONG = "The server answered with a record of a kind that was not asked for. Nothing of it is shown.";

  test.each<[string, string, unknown, string]>([
    ["a record", "Patient", { resourceType: "Patient", id: "1" }, "The server's answer is not the result of a search."],
    [
      "a Bundle of another type",
      "Patient",
      { ...searchset({ ids: [1] }), type: "history" },
      "The server's answer is not the result of a search.",
    ],
    [
      "an OperationOutcome",
      "Patient",
      { resourceType: "OperationOutcome" },
      "The server's answer is not the result of a search.",
    ],
    [
      "a match of another kind",
      "Patient",
      searchset({ ids: [1], entries: [match({ resourceType: "Basic" }, "match")] }),
      WRONG,
    ],
    [
      "a record of another kind without a mode",
      "Patient",
      searchset({ entries: [match({ resourceType: "Basic" })] }),
      WRONG,
    ],
    ["an included record nobody asked for", "Patient", searchset({ included: ["Organization/o1"] }), WRONG],
    ["a mode nobody knows", "Patient", searchset({ entries: [match({ resourceType: "Patient" }, "near")] }), WRONG],
    [
      "a record without a kind",
      "Patient?_include=Patient:organization",
      searchset({ entries: [match({ id: "1" })] }),
      WRONG,
    ],
    [
      "a list of records that is none",
      "Patient",
      { ...searchset(), entry: { resource: { resourceType: "Patient", id: "1" } } },
      "The server's answer cannot be read whole: its entry is no list. Nothing of it is shown.",
    ],
    [
      "a list of links that is none",
      "Patient",
      { ...searchset({ ids: [1] }), link: { relation: "next", url: next(1) } },
      "The server's answer cannot be read whole: its link is no list.",
    ],
    [
      "a next page without an address",
      "Patient",
      { ...searchset({ ids: [1] }), link: [{ relation: "next" }] },
      "The server's answer cannot be read whole: its link to the next page has no address.",
    ],
    ...[null, ""].map((url): [string, string, unknown, string] => [
      `a next page with the address ${JSON.stringify(url)}`,
      "Patient",
      { ...searchset({ ids: [1] }), link: [{ relation: "next", url }] },
      "The server's answer cannot be read whole: its link to the next page has no address.",
    ]),
    [
      "a list of versions that is none",
      "Patient/p1/_history",
      { resourceType: "Bundle", type: "history", entry: {} },
      "The server's answer cannot be read whole: its entry is no list.",
    ],
    [
      "a total that is no number",
      "Patient",
      { ...searchset({ ids: [1] }), total: "120" },
      "The server's answer cannot be read whole: its total is no number.",
    ],
    [
      "a filter that was passed over",
      "Patient?gender=male",
      searchset({ ids: [1], self: "http://x/fhir/Patient?_count=50" }),
      "The server did not use this filter: gender.",
    ],
  ])("%s is an error and no row", async (_what, text, answer, sentence) => {
    await expect(reading(text, answer).reader.next(10)).rejects.toThrow(sentence);
  });

  test("is not one where a record without a mode is of the asked kind, or of another that may be included", async () => {
    const entries = [match({ resourceType: "Patient", id: "1" }), match({ resourceType: "Organization", id: "o1" })];
    const { rows } = await drained(reading("Patient?_include=Patient:organization", searchset({ entries })).reader);
    expect(rows.map(({ _searchMode: mode }) => mode)).toEqual([undefined, "include"]);
  });

  test("is not one where a part of it that says nothing is null", async () => {
    const answer = { ...searchset({ ids: [1] }), link: null, total: null };
    expect((await drained(reading("Patient", answer).reader)).ids).toEqual(["1"]);
  });

  test("names the parameters it used, which those of a later page need not be", async () => {
    const self = "http://x/fhir/Patient?gender=male";
    const answers = [searchset({ ids: [1], self, next: next(1) }), searchset({ ids: [2], self: next(1) })];
    expect((await drained(reading("Patient?gender=male", ...answers).reader)).ids).toEqual(["1", "2"]);
  });
});

describe("what is said", () => {
  const text = (diagnostics: string, mode?: string) => ({
    resource: { resourceType: "OperationOutcome", issue: [{ severity: "warning", code: "x", diagnostics }] },
    ...(mode === undefined ? {} : { search: { mode } }),
  });
  const saidOf = async (request: string, ...answers: readonly unknown[]) =>
    (await drained(reading(request, ...answers).reader)).said;
  const NONE = "No record matches, or this sign-in may not see those that do.";

  test("of a result without a row", async () => {
    expect(await saidOf("Patient?name=x", searchset({ total: 0 }))).toEqual([NONE]);
    expect(await saidOf("Patient?name=a+b", searchset())).toEqual([
      `${NONE} + is read as a plus sign; write %20 for a blank.`,
    ]);
    expect(await saidOf("Patient?name=a+b", searchset({ ids: [1] }))).toEqual([]);
  });

  test("of a day alone, which servers read in two ways, with the first rows and with a number", async () => {
    const day =
      "A server may read a day alone as its first moment, and leave the rest of it out. For whole days write ge and lt, such as date=ge2026-12-10&date=lt2026-12-11.";
    expect(await saidOf("Observation?date=2026-12-10", searchset({ total: 0 }))).toEqual([day, NONE]);
    expect(await saidOf("Observation?date=2026-12-10&_summary=count", searchset({ total: 0 }))).toEqual([day]);
    expect(await saidOf("Observation?date=ge2026-12-10", searchset({ total: 0 }))).toEqual([NONE]);
  });

  test("of a total that is larger than what came", async () => {
    const short = reading("Patient", searchset({ ids: [1], total: 120 }));
    expect((await drained(short.reader)).said).toEqual([
      "The server states 120 matches and gave 1, with no further page. Some are missing here.",
    ]);
    expect(short.reader.whole).toBe(false);
    // The total of the last answer that states one is taken.
    const answers = [searchset({ ids: [1], total: 9, next: next(1) }), searchset({ ids: [2], total: 2 })];
    expect(await saidOf("Patient", ...answers)).toEqual([SEVERAL]);
  });

  test("of an estimate, which is not compared with the rows", async () => {
    const said = await saidOf("Patient?_total=estimate", searchset({ ids: [1], total: 1_204 }));
    expect(said).toEqual(["The server estimates that 1,204 records match."]);
  });

  test("of records the server left elements out of, where the text did not ask for that", async () => {
    const entries = [{ resource: { resourceType: "Patient", id: "1", meta: { tag: [{ code: "SUBSETTED" }] } } }];
    const sentence = "The server left elements out of some records. Read one by itself to see it whole.";
    expect(await saidOf("Patient", searchset({ entries: [...entries, ...entries] }))).toEqual([sentence]);
    expect(await saidOf("Patient?_elements=id", searchset({ entries }))).toEqual([]);
    expect(await saidOf("Patient?_summary=true", searchset({ entries }))).toEqual([]);
  });

  test("by the server, whatever mode its text has, once over all pages", async () => {
    const answers = [
      searchset({ ids: [1], entries: [text("slow", "outcome")], next: next(1) }),
      searchset({ ids: [2], entries: [text("slow"), text("odd", "match")] }),
    ];
    const { said, ids } = await drained(reading("Patient", ...answers).reader);
    expect(ids).toEqual(["1", "2"]);
    expect(said).toEqual(["The server says: slow", "The server says: odd", SEVERAL]);
  });

  test("of entries without a record", async () => {
    const said = await saidOf(
      "Patient",
      searchset({ ids: [1], entries: [{ fullUrl: "http://fhir.test/fhir/Patient/2" }] }),
    );
    expect(said).toEqual(["The server named matches without their records. They are not shown."]);
  });

  test("of a kind whose filters the server does not state", async () => {
    const said = await saidOf("Basic?code=x", searchset({ kind: "Basic", ids: [1] }));
    expect(said).toEqual(["This server does not state which filters Basic takes, so their names were not checked."]);
  });
});

describe("an answer that is too large", () => {
  test("is asked for again with fewer records, where it is the first", async () => {
    const { reader, forms } = reading("Patient", tooLarge(), tooLarge(), searchset({ ids: [1] }));
    expect((await drained(reader)).ids).toEqual(["1"]);
    expect(forms()).toEqual(["_count=500", "_count=62", "_count=7"]);
  });

  test("is an error where one record is, or where a later page is", async () => {
    const TOO_LARGE =
      "The records here are larger than one answer may hold, 32 MiB or 1,000,000 values. Name the elements";
    const one = reading("Patient?_count=1", tooLarge());
    await expect(one.reader.next(10)).rejects.toThrow(TOO_LARGE);
    expect(one.asked).toHaveLength(1);
    const later = reading("Patient", searchset({ ids: [1], next: next(1) }), tooLarge());
    await later.reader.next(10);
    await expect(later.reader.next(10)).rejects.toThrow(TOO_LARGE);
    expect(later.asked).toHaveLength(2);
  });
});

test("a reader that goes on for another page leaves the first as it was", async () => {
  const { reader } = reading("Patient", searchset({ ids: [1], next: next(1) }));
  await reader.next(1);
  const other = scripted(searchset({ ids: [2] }));
  const onward = reader.onward(other.send);
  expect((await onward.next(1)).rows).toHaveLength(1);
  expect([onward.ended, reader.ended]).toEqual([true, false]);
});

describe("a count", () => {
  test("is one row with the number", async () => {
    const { reader, forms } = reading("Patient?gender=male&_summary=count", searchset({ total: 7 }));
    expect(await drained(reader)).toEqual({ rows: [{ total: 7 }], ids: [undefined], said: [] });
    expect(forms()).toEqual(["gender=male&_summary=count"]);
  });

  test.each([
    ["without a number", searchset(), "The server stated no number."],
    [
      "of a search with fewer filters",
      searchset({ total: 7, self: "http://x/fhir/Patient?_count=0" }),
      "did not use this filter",
    ],
    ["that is another answer", { resourceType: "Patient" }, "is not the result of a search"],
  ])("%s is an error", async (_what, answer, sentence) => {
    await expect(reading("Patient?gender=male&_summary=count", answer).reader.next(1)).rejects.toThrow(sentence);
  });

  test("that is an estimate says so", async () => {
    const { said } = await drained(reading("Patient?_summary=count&_total=estimate", searchset({ total: 7 })).reader);
    expect(said).toEqual(["The server estimates that 7 records match."]);
  });
});

describe("a record", () => {
  const PATIENT = { resourceType: "Patient", id: "p1", meta: { versionId: "2" } };

  test("is its elements as they are", async () => {
    const { reader, asked } = reading("Patient/p1", { ...PATIENT, name: [{ family: "Testa" }] });
    expect((await drained(reader)).rows).toEqual([{ ...PATIENT, name: [{ family: "Testa" }] }]);
    expect(asked).toEqual([{ route: "record", kind: "Patient", id: "p1", hides: ["p1"] }]);
  });

  test.each([
    ["another kind", "Patient/p1", { ...PATIENT, resourceType: "Basic" }, "another record than the one"],
    ["another id", "Patient/p1", { ...PATIENT, id: "p2" }, "another record than the one"],
    [
      "an OperationOutcome",
      "Patient/p1",
      { resourceType: "OperationOutcome", id: "p1" },
      "another record than the one",
    ],
    ["another version", "Patient/p1/_history/1", PATIENT, "another version than the one"],
    ["no version", "Patient/p1/_history/1", { resourceType: "Patient", id: "p1" }, "another version than the one"],
  ])("of %s is an error and no row", async (_what, text, answer, sentence) => {
    await expect(reading(text, answer).reader.next(1)).rejects.toThrow(sentence);
  });

  test("of the asked version is shown", async () => {
    const { reader, asked } = reading("Patient/p1/_history/2", PATIENT);
    expect((await drained(reader)).rows).toEqual([PATIENT]);
    expect(asked[0]).toMatchObject({ route: "version", version: "2" });
  });
});

describe("a history", () => {
  const version = (number: string, method: string, id = "p1") => ({
    request: { method, url: `Patient/${id}/_history/${number}` },
    response: { status: method === "POST" ? "201 Created" : "200 OK", etag: `W/"${number}"` },
    ...(method === "DELETE" ? {} : { resource: { resourceType: "Patient", id, meta: { versionId: number } } }),
  });
  const history = (entry: readonly unknown[], link?: string) => ({
    resourceType: "Bundle",
    type: "history",
    total: 3,
    entry,
    ...(link === undefined ? {} : { link: [{ relation: "next", url: link }] }),
  });

  test("is a row for each version, over every page, and asks for no number of them", async () => {
    const link = "http://fhir.test/fhir/Patient/p1/_history?page=2";
    const first = history([version("3", "DELETE"), version("2", "PUT")], link);
    const { reader, asked } = reading("Patient/p1/_history", first, history([version("1", "POST")]));
    const { rows, said } = await drained(reader);
    expect(rows.map(({ versionId, change }) => [versionId, change])).toEqual([
      ["3", "deleted"],
      ["2", "changed"],
      ["1", "created"],
    ]);
    expect(said).toEqual([SEVERAL]);
    expect(asked).toEqual([
      { route: "history", kind: "Patient", id: "p1", hides: ["p1"] },
      { route: "page", rest: "/Patient/p1/_history", query: "page=2", hides: ["p1"] },
    ]);
  });

  test.each<[string, unknown, string]>([
    ["another record's version", history([version("1", "PUT", "p2")]), "another record than the one"],
    ["another record's deletion", history([version("1", "DELETE", "p2")]), "another record than the one"],
    ["a deletion of an id that starts alike", history([version("1", "DELETE", "p12")]), "another record than the one"],
    ["a search", searchset({ ids: ["p1"] }), "is not the history of a record"],
  ])("with %s is an error and no row", async (_what, answer, sentence) => {
    await expect(reading("Patient/p1/_history", answer).reader.next(1)).rejects.toThrow(sentence);
  });

  test("without a version, or with fewer than the server states, says so", async () => {
    const none = reading("Patient/p1/_history", { ...history([]), total: 0 });
    expect((await drained(none.reader)).said).toEqual(["The server states no version of this record."]);
    const few = reading("Patient/p1/_history", history([version("3", "PUT")]));
    expect((await drained(few.reader)).said).toEqual([
      "The server states 3 versions and gave 1, with no further page. Some are missing here.",
    ]);
  });
});
