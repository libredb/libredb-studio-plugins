/** The check before sending: what goes out, and the sentence of each search that does not. */
import { describe, expect, test } from "bun:test";
import { checkFilters, type Pair } from "../../src/filters";
import { described } from "../helpers/descriptions";

const KINDS = described({
  kinds: {
    Patient: {
      name: "string",
      family: "string",
      gender: "token",
      birthdate: "date",
      identifier: "token",
      organization: "reference",
    },
    Observation: {
      patient: "reference",
      subject: "reference",
      code: "token",
      date: "date",
      "value-quantity": "quantity",
      "code-value-date": "composite",
    },
    Organization: { name: "string", url: "uri" },
    Basic: {},
  },
});

/** The parameters of a text that holds no escape. */
const pairsOf = (query: string): readonly Pair[] =>
  query.split("&").map((part) => [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)]);
const check = (text: string) => {
  const [kind = "", query = ""] = text.split(/\?(.*)/);
  return checkFilters(kind, query === "" ? [] : pairsOf(query), KINDS);
};

test.each([
  "Patient",
  "Patient?_id=p1",
  "Patient?identifier=http://example.test/mrn|1",
  "Patient?identifier=|1",
  "Patient?family=Testa&gender=female",
  "Patient?birthdate=ge1960-01-01&birthdate=lt1970-01-01",
  "Patient?birthdate=1961",
  "Patient?birthdate=gt2020,lt1960-05",
  "Patient?birthdate=ge2026-12-01T10:00:00Z",
  "Patient?name:exact=Testa",
  "Patient?name=a\\,b",
  "Patient?name=李伟",
  "Patient?family:exact=-",
  "Patient?birthdate:missing=true",
  "Observation?date=ap2026-12-10T08:00:00.123+03:00",
  "Patient?gender:not=male",
  "Patient?gender:missing=true",
  "Patient?organization:identifier=http://example.test|7",
  "Patient?_lastUpdated=gt2020-01-01",
  "Patient?_has:Observation:patient:code=8867-4",
  "Patient?_has:Observation:patient:subject:Patient.name=x",
  "Patient?_has:Observation:subject:_has:Observation:subject:code=1",
  "Patient?_sort=-_lastUpdated,birthdate&_count=5",
  "Patient?_include=Patient:organization&_include:iterate=Patient:organization:Organization",
  "Patient?_revinclude=Observation:subject&_revinclude:iterate=Observation:*",
  "Observation?subject=Patient/p1",
  "Observation?subject:Patient.name=Testa",
  "Observation?patient.name=Testa",
  "Observation?patient:Observation.code=8867-4",
  "Observation?subject:Patient.organization:Organization.name=x",
  "Observation?value-quantity=gt60|http://unitsofmeasure.org|/min",
  "Observation?code-value-date=8867-4$gt2026-01-01",
  "Observation?_elements=status,code&_total=accurate",
  "Observation?_summary=count",
  "Organization?url:below=http://example.test",
  "Organization?_source=http://example.test",
])("%s is sent", (text) => {
  expect(check(text).isUnchecked).toBe(false);
});

test("a filter behind patient is one of any kind where the server states no Patient", () => {
  const kinds = { Observation: { patient: "reference", code: "token" } };
  const pairs: readonly Pair[] = [["patient.code", "1"]];
  expect(checkFilters("Observation", pairs, described({ kinds }))).toMatchObject({ isUnchecked: false });
});

test.each([
  ["Patient?brithdate=1961-05-17", "Patient has no filter brithdate on this server. Did you mean birthdate?"],
  ["Patient?height=180", "Patient has no filter height on this server."],
  ["Observation?Code=1", "Observation has no filter Code on this server. Did you mean code?"],
  ["Patient?family:not=Testa", "family is a string and takes exact, contains and missing, not :not."],
  [
    "Patient?gender:is=female",
    "gender is a token and takes text, not, above, below, in, not-in, of-type and missing, not :is.",
  ],
  ["Patient?birthdate:exact=1961", "birthdate is a date and takes missing, not :exact."],
  ["Patient?gender:missing=female", "gender:missing is true or false."],
  ["Patient?gender=", "gender has no value, or an empty one between commas. A server may answer every record then."],
  ["Patient?gender=male,,female", "gender has no value, or an empty one between commas."],
  ["Patient?gender=male, ", "gender has no value, or an empty one between commas."],
  ["Patient?identifier=|", "identifier has no value, or an empty one between commas."],
  ["Patient?family=*", "family needs a letter or a digit in each value. A server may answer every record then."],
  ["Patient?name:contains=_", "name needs a letter or a digit in each value."],
  ["Patient?name=Testa,%", "name needs a letter or a digit in each value."],
  ["Patient?family=\u0301", "family needs a letter or a digit in each value."],
  ["Patient?_has:Observation:patient:code=", "code has no value, or an empty one between commas."],
  ["Observation?date=ge2026", "Write a whole day behind ge, such as ge2026-01-01."],
  ["Observation?date=le2026-12", "Write lt and the day after the last one, such as lt2027-01-01."],
  ["Observation?date=2026-12-01,ge2026-12", "Write a whole day behind ge, such as ge2026-01-01."],
  ["Observation?code-value-date=8867-4$ge2026", "Write a whole day behind ge, such as ge2026-01-01."],
  ["Observation?subject:Patient.birthdate=le2026", "Write lt and the day after the last one, such as lt2027-01-01."],
  ["Observation?date=>=2026", "Write a whole day behind ge, such as ge2026-01-01."],
  ["Observation?date=<=2026-12", "Write lt and the day after the last one, such as lt2027-01-01."],
  ["Observation?date=ge２０２６", "Write a whole day behind ge, such as ge2026-01-01."],
  ["Observation?date=ge2026‐12", "Write a whole day behind ge, such as ge2026-01-01."],
  [
    "Observation?date=>2026-12-10",
    "Write a date as 2026-12-10 or 2026-12-10T08:00:00Z, with a comparison such as ge or lt right in front of it.",
  ],
  [
    "Observation?date=2026-12-10,>=2026-12-11",
    "Write a date as 2026-12-10 or 2026-12-10T08:00:00Z, with a comparison such as ge or lt right in front of it.",
  ],
  [
    "Observation?date=GE2026-12-10",
    "Write a date as 2026-12-10 or 2026-12-10T08:00:00Z, with a comparison such as ge or lt right in front of it.",
  ],
  [
    "Observation?date=ge 2026-12-10",
    "Write a date as 2026-12-10 or 2026-12-10T08:00:00Z, with a comparison such as ge or lt right in front of it.",
  ],
  [
    "Observation?date=２０２６-12-10",
    "Write a date as 2026-12-10 or 2026-12-10T08:00:00Z, with a comparison such as ge or lt right in front of it.",
  ],
  [
    "Patient?birthdate=17.05.1961",
    "Write a date as 2026-12-10 or 2026-12-10T08:00:00Z, with a comparison such as ge or lt right in front of it.",
  ],
  [
    "Patient?_has:Observation:patient:date=>=2026-12-10",
    "Write a date as 2026-12-10 or 2026-12-10T08:00:00Z, with a comparison such as ge or lt right in front of it.",
  ],
  [
    "Patient?_lastUpdated=>2026-01-01",
    "Write a date as 2026-12-10 or 2026-12-10T08:00:00Z, with a comparison such as ge or lt right in front of it.",
  ],
  ["Observation?code-value-date=8867-4$>=2026", "Write a whole day behind ge, such as ge2026-01-01."],
  ["Patient?_lastUpdated=ge2026-01", "Write a whole day behind ge, such as ge2026-01-01."],
  ["Observation?subject:Patient=p1", "Write the kind in front of the id: subject=Patient/123."],
  ["Observation?subject:Patient.nosuch=1", "Patient has no filter nosuch on this server."],
  ["Observation?subject:Nope.name=1", 'This server states no kind "Nope". See the tree.'],
  ["Observation?subject.nosuch=1", "No kind of record has a filter nosuch on this server."],
  ["Observation?patient.code=1", "Patient has no filter code on this server."],
  ["Observation?code.name=1", "code does not lead to another record, so no filter of one can stand behind it."],
  ["Patient?_has:Nope:patient:code=1", 'This server states no kind "Nope". See the tree.'],
  ["Patient?_has:Observation:code:code=1", "code does not lead to another record"],
  ["Patient?_has:Observation:patient:nosuch=1", "Observation has no filter nosuch on this server."],
  [
    "Patient?_has:Observation:patient:code:not=1",
    "code takes no modifier behind _has, since a server may pass over one there. Take it out.",
  ],
  ["Patient?_has:Observation:patient:code:missing=true", "code takes no modifier behind _has"],
  ["Patient?_has:Observation:patient:subject:Patient.name:exact=x", "name takes no modifier behind _has"],
  ["Observation?subject:Patient._has:Observation:patient:code:not=1", "code takes no modifier behind _has"],
  ["Patient?_has:Basic:author:anything:odd=1", "anything takes no modifier behind _has"],
  ["Patient?_has=1", "Write _has as _has:Observation:patient:code=..."],
  [`Observation?${"subject.".repeat(6)}name=1`, "A filter leads over at most 5 records."],
  [`Patient?${"_has:Observation:subject:".repeat(6)}code=1`, "A filter leads over at most 5 records."],
  ["Observation?_sort=nosuch", "Observation has no filter nosuch on this server."],
  ["Observation?_sort=", "_sort has no value."],
  ["Observation?_sort=date,", "_sort has no value."],
  ["Observation?_include=Observation:nosuch", "Observation has no filter nosuch on this server."],
  ["Observation?_include=Observation:code", "code does not lead to another record"],
  ["Observation?_include=Observation", "Write _include as _include=Observation:subject"],
  ["Observation?_include=Observation:subject:Nope", 'This server states no kind "Nope". See the tree.'],
  ["Observation?_revinclude=Nope:subject", 'This server states no kind "Nope". See the tree.'],
  ["Observation?_count=abc", "_count is a whole number from 1 to 1,000,000. To count, write _summary=count."],
  ["Observation?_count=0", "_count is a whole number from 1 to 1,000,000."],
  ["Observation?_count=-1", "_count is a whole number from 1 to 1,000,000."],
  ["Observation?_count=1000001", "_count is a whole number from 1 to 1,000,000."],
  ["Observation?_count=1&_count=2", "_count stands twice."],
  ["Observation?_sort=date&_sort=code", "_sort stands twice."],
  ["Observation?_summary=counts", "_summary is one of true, text, data, false, count."],
  ["Observation?_total=exact", "_total is one of none, estimate, accurate."],
  ["Nope?name=1", 'This server states no kind "Nope". See the tree.'],
])("%s is refused before it is sent", (text, sentence) => {
  const sent = () => check(text);
  expect(sent).toThrow(sentence);
  expect(sent).toThrow(/ Nothing was sent\.$/);
});

describe("what a server may pass over", () => {
  test.each([
    "_text",
    "_content",
    "_filter",
    "_query",
    "_contained",
    "_containedType",
    "_type",
    "_offset",
    "_page",
    "_format",
    "_pretty",
    "_getpages",
    "_getpagesoffset",
  ])("%s is not sent, be it stated or not", (name) => {
    const stated = described({ kinds: { Patient: { [name]: "string" } } });
    for (const description of [KINDS, stated]) {
      expect(() => checkFilters("Patient", [[name, "x"]], description)).toThrow(
        `${name} is not sent: a server may pass over it and answer every record. Nothing was sent.`,
      );
    }
  });
});

describe("a kind without a stated filter", () => {
  test("is searched with any, and it is said that they were not checked", () => {
    expect(check("Basic?anything:odd=1&author.name=x&_sort=y").isUnchecked).toBe(true);
    expect(check("Basic").isUnchecked).toBe(false);
    expect(check("Basic?_count=1").isUnchecked).toBe(false);
  });

  test("still takes no empty value and nothing that is passed over", () => {
    expect(() => check("Basic?anything=")).toThrow("has no value");
    expect(() => check("Basic?_filter=x")).toThrow("is not sent");
  });
});

test.each([
  ["Observation?date=2026-12-10", true],
  ["Observation?date=eq2026-12", true],
  ["Observation?date=le2026-12-10", true],
  ["Observation?date=ge2026-12-10&_lastUpdated=gt2026-12-10", true],
  ["Patient?_has:Observation:patient:date=2026-12-10", true],
  ["Observation?date=ge2026-12-10&date=lt2026-12-11", false],
  ["Observation?date=eb2026-12-10", false],
  ["Observation?date=le2026-12-10T23:59:59Z", false],
  ["Observation?date:missing=true", false],
  ["Patient?birthdate=1961-05-17", false],
  ["Observation?value-quantity=2026", false],
])("whether %s has a day alone that servers read in two ways: %p", (text, hasBareDay) => {
  expect(check(text).hasBareDay).toBe(hasBareDay);
});

test("no sentence repeats a value", () => {
  const values = [
    "Patient?nosuch=Testa",
    "Patient?family:not=Testa",
    "Patient?gender=,Testa",
    "Patient?_summary=Testa",
  ];
  for (const text of [
    ...values,
    "Patient?_count=Testa",
    "Patient?gender:missing=Testa",
    "Observation?subject:Patient=Testa",
  ]) {
    let said = "";
    try {
      check(text);
    } catch (error) {
      said = (error as Error).message;
    }
    expect(said).toEndWith("Nothing was sent.");
    expect(said).not.toContain("Testa");
  }
});
