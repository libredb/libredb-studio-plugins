/** The editor's text: the four forms it may have, and what every other one is told. */
import { describe, expect, test } from "bun:test";
import { readRequest, type SearchRequest } from "../../src/request";
import { described } from "../helpers/descriptions";

const ADDRESSES = { basePath: "/fhir", address: "http://fhir.test:8080/fhir", stated: undefined };
const DESCRIPTION = described();
const read = (text: string) => readRequest(text, DESCRIPTION, ADDRESSES);
const search = (text: string) => read(text) as SearchRequest;

describe("a search", () => {
  test("is a kind with its parameters, decoded, `_count` apart from the others", () => {
    expect(read("GET Patient?name=Anna%20Testa&_count=20&_sort=-birthdate")).toEqual({
      reads: "search",
      kind: "Patient",
      pairs: [
        ["name", "Anna Testa"],
        ["_sort", "-birthdate"],
      ],
      filters: ["name"],
      limit: 20,
      countOnly: false,
      isUnchecked: false,
      hasPlus: false,
      hasBareDay: false,
      hides: ["Anna Testa"],
    });
  });

  test.each(["Patient", "GET Patient", "GET  /Patient", "Patient?", "http://fhir.test:8080/fhir/Patient", " Patient "])(
    "%p asks for every record of the kind",
    (text) => {
      expect(read(text)).toMatchObject({ reads: "search", kind: "Patient", pairs: [], limit: undefined });
    },
  );

  test("goes on in lines that start with the sign of a parameter, between comments", () => {
    const text = "# the woman of room 2\nGET Patient\n  ?family=Testa\n\n  # and\r\n  &gender=female\n";
    expect(search(text).pairs).toEqual([
      ["family", "Testa"],
      ["gender", "female"],
    ]);
  });

  test("keeps a name that stands twice, a plus sign, an equals sign and a number sign", () => {
    expect(search("Observation?date=ge2026-01-01&date=lt2026-02-01").filters).toEqual(["date", "date"]);
    const plus = search("Observation?date=2026-01-01T10:00:00+01:00&code=a=b#c");
    expect(plus.pairs).toEqual([
      ["date", "2026-01-01T10:00:00+01:00"],
      ["code", "a=b#c"],
    ]);
    expect(plus.hasPlus).toBe(true);
  });

  test("for a number alone is one, and a name of the answer is no filter", () => {
    const counted = search("Patient?_summary=count&gender=male&_include=Patient:organization");
    expect([counted.countOnly, counted.filters, counted.hides]).toEqual([true, ["gender"], ["male"]]);
  });
});

test("a record, its history and one version are read by their path", () => {
  expect(read("GET Patient/p1")).toEqual({ reads: "record", kind: "Patient", id: "p1" });
  expect(read("Patient/p1/_history")).toEqual({ reads: "history", kind: "Patient", id: "p1" });
  expect(read("Patient/p-1.a/_history/2")).toEqual({ reads: "version", kind: "Patient", id: "p-1.a", version: "2" });
});

test.each([
  ["", "Write one request, such as GET Patient?name=..."],
  ["# only a comment", "Write one request, such as GET Patient?name=..."],
  ["GET", "Name the kind of record first, such as Patient?name=..."],
  ["POST Patient", "Only GET is taken: this package reads and writes nothing."],
  ["DELETE Patient/p1", "Only GET is taken: this package reads and writes nothing."],
  [
    "Patient\nObservation",
    "A request is one line. It goes on in the next one where that starts with &, or with the first ? of the request.",
  ],
  ["Patient?family=Testa\n?gender=male", "A request is one line."],
  ["Patient\n?family=Testa\n?gender=male", "A request is one line."],
  ["https://other.test/fhir/Patient", "This address is not the one of this connection."],
  ["Patient/p1/Observation", "A search inside one record is not sent. Write GET Observation?patient=Patient/..."],
  ["Organization/o1/Observation", "A search inside one record is not sent."],
  ["Patient/p1/$everything", "Operations such as $everything are not run. Search each kind by itself."],
  ["$export", "Operations such as $everything are not run."],
  ["metadata", "The description of the server is in the tree: open the source of a kind."],
  ["_history", "The history of one record is read, such as GET Patient/123/_history."],
  ["Patient/_history", "The history of one record is read, such as GET Patient/123/_history."],
  ["?name=x", "Name the kind of record first, such as Patient?name=..."],
  ["_search?name=x", "Name the kind of record first, such as Patient?name=..."],
  ["Patiend?name=x", 'This server states no kind "Patiend". See the tree.'],
  ["Nope/1", 'This server states no kind "Nope". See the tree.'],
  ["Patient/p1?_format=json", "A single record takes no parameters."],
  ["Patient/p1/_history?_count=1", "A single record takes no parameters."],
  ["Patient/a_b", "An id holds letters, digits, - and . alone, at most 64 of them."],
  ["Patient/..", "An id holds letters, digits, - and . alone, at most 64 of them."],
  [`Patient/${"a".repeat(65)}`, "An id holds letters, digits, - and . alone, at most 64 of them."],
  ["Patient/p1/_history/..", "Write a search, a record"],
  ["Patient/p1/_history/1/2", "Write a search, a record"],
  ["Patient/p1/", "Write a search, a record"],
  ["patient?name=x", "Write a search, a record"],
  ["Patient?name", "Each parameter is written as name=value, with %26 for an & in a value."],
  ["Patient?=x", "Each parameter is written as name=value"],
  ["Patient?name=%zz", "A % in an address starts an escape such as %20. Write %25 for the sign itself."],
  [`Patient?${"name=x&".repeat(101)}`, "A search has at most 100 parameters."],
  [`Patient?name=${"x".repeat(65_536)}`, "A request has at most 65,536 characters."],
])("%j is refused", (text, sentence) => {
  expect(() => read(text)).toThrow(sentence);
  expect(() => read(text)).toThrow(/Nothing was sent\.$/);
});
