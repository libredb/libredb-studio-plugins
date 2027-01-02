/** What a row says of a filter: that it fits, that it holds another value, or nothing. */
import { describe, expect, test } from "bun:test";
import { FILTERS } from "../../src/filters";
import { checkerOf } from "../../src/row-check";
import { element, rowOf } from "../helpers/elements";

const verdict = (word: string, asked: string, value: unknown): string => {
  const filter = [...FILTERS.studies, ...FILTERS.instances].find((each) => each.word === word);
  if (filter === undefined) throw new Error(`no filter ${word}`);
  return checkerOf(filter, asked)(rowOf({ [word]: value }));
};

const YAMADA = { Alphabetic: "Yamada^Tarou", Ideographic: "山田^太郎", Phonetic: "やまだ^たろう" };

test.each<[string, string, unknown, string]>([
  ["PatientName", "Testa^Anna", "Testa^Anna^Maria", "fits"],
  ["PatientName", "testa*", "TESTA^ANNA", "fits"],
  ["PatientName", "Ornek^Ayse", "Örnek^Ayşe", "fits"],
  ["PatientName", "*Anna*", "Testa^Anna", "fits"],
  ["PatientName", "Anna^Testa", "Testa^Anna", "other"],
  ["PatientName", "Testa Anna", "Testa^Anna", "fits"],
  ["PatientName", "山田", YAMADA, "fits"],
  ["PatientName", "やまだ*", YAMADA, "fits"],
  ["PatientName", "Yamada^Tarou=山田^太郎", YAMADA, "fits"],
  ["PatientName", "Suzuki", YAMADA, "other"],
  ["PatientName", "Testa", undefined, "unstated"],
  ["PatientName", "Testa", {}, "unstated"],
  ["PatientName", "Testa", "^", "unstated"],
  // A part without a sign beside it is a whole one.
  ["PatientName", "Li", "Oliver^Kim", "other"],
  ["PatientName", "Doe", "Doering^Hans", "other"],
  ["PatientName", "Doe^Jane", "Doering^Janet", "other"],
  ["PatientName", "Doe^Jan*", "Doe^Janet", "fits"],
  ["PatientName", "D?e*", "Doering^Hans", "fits"],
  ["PatientName", "*a*e*", "Testa^Anne", "fits"],
  ["PatientName", "O'Neil (Jr.)", "O'Neil^(Jr.)", "fits"],
  ["PatientName", "Smith-Jones^A*", "Smith-Jones^Anna", "fits"],
  ["PatientName", "Smith-Jones", "Smith-Johnson", "other"],
  ["PatientName", "Smith", "Smith-Jones^Anna", "fits"],
  ["PatientName", "Jones", "Smith-Jones^Anna", "fits"],
  ["PatientName", "Smith Jones", "Smith-Jones^Anna", "fits"],
  ["PatientName", "Neil", "O'Neil^Anna", "fits"],
  ["PatientName", "Hamid", "Al.Hamid^Anna", "fits"],
  // A sign ends a part by itself, and a blank may be left out of a name.
  ["PatientName", "O' Neil", "O'Neil^Anna", "fits"],
  ["PatientName", "Al. Hamid", "Al.Hamid^Anna", "fits"],
  ["PatientName", "O'^Anna", "O'Neil^Anna", "fits"],
  ["PatientName", "De La Cruz", "Delacruz^Anna", "fits"],
  ["PatientName", "山*", YAMADA, "fits"],
  ["PatientID", "MR-1", "MR-1", "fits"],
  ["PatientID", "mr-1", "MR-1 ", "fits"],
  ["PatientID", "MR-1", "MR-10", "other"],
  ["PatientID", "MR-?", "MR-1", "fits"],
  ["PatientID", "MR-?", "XR-1", "other"],
  // A letter may be several signs once accents and case are off it, so ? is as lenient as *.
  ["StudyDescription", "Fu?", "Fuß", "fits"],
  ["StudyDescription", "흉?", "흉부", "fits"],
  ["StudyDescription", "CT ?", "CT ½", "fits"],
  ["StudyDescription", "CT?", "MR HEAD", "other"],
  ["PatientID", "*-1*", "MR-10", "fits"],
  ["PatientID", "A*B*C", "AxxBxBxC", "fits"],
  ["PatientID", "A*B*C", "AxxBxBx", "other"],
  ["PatientID", "MR-1", ["MX-2", "MR-1"], "fits"],
  ["PatientID", "MR-1", "", "unstated"],
  ["PatientID", "MR-1", [null], "unstated"],
  ["PatientBirthDate", "19630712", "19630712", "fits"],
  ["PatientBirthDate", "19630712", "1963.07.12", "fits"],
  ["PatientBirthDate", "19630101-19631231", "19630712", "fits"],
  ["PatientBirthDate", "19640101-", "19630712", "other"],
  ["PatientBirthDate", "-19621231", "19630712", "other"],
  ["PatientBirthDate", "19630712", "1963", "unstated"],
  ["StudyTime", "101530-101530", "101530.250000", "fits"],
  ["StudyTime", "101500-101529", "101530.250000", "other"],
  ["StudyTime", "101500-", "10", "fits"],
  ["StudyTime", "110000-", "10", "other"],
  ["StudyTime", "101500-101559", "10:15:30", "fits"],
  ["StudyTime", "101500-", "noon", "unstated"],
  ["StudyInstanceUID", "1.2,1.3", "1.3", "fits"],
  ["StudyInstanceUID", "1.2", "1.20", "other"],
  ["StudyInstanceUID", "1.2", "1.2\0", "fits"],
  ["PatientSex", "f", "F", "fits"],
  ["PatientSex", "F", "M", "other"],
  ["ModalitiesInStudy", "CT,MR", ["SR", "MR"], "fits"],
  ["ModalitiesInStudy", "CT", ["KO"], "other"],
  ["SeriesNumber", "3", 3, "fits"],
  ["SeriesNumber", "3", "3", "fits"],
  ["SeriesNumber", "3", JSON.rawJSON("3.0"), "fits"],
  ["SeriesNumber", "3", 30, "other"],
])("%s=%s against %p: %s", (word, asked, value, expected) => {
  expect(verdict(word, asked, value)).toBe(expected);
});

test("a name with any sign in it fits itself", () => {
  const filter = FILTERS.studies.find(({ word }) => word === "PatientName") as (typeof FILTERS.studies)[number];
  const signs = Array.from({ length: 0x7f - 0x20 }, (_, at) => String.fromCodePoint(0x20 + at));
  const names = signs.flatMap((sign) => [`Do${sign}e`, `Doe${sign}`, `${sign}Doe`]);
  for (const name of [...names, "Smith-Jones", "O'Neil", "Al.Hamid"]) {
    expect([name, checkerOf(filter, name)(rowOf({ PatientName: name }))]).toEqual([name, "fits"]);
  }
});

test("a row without the element says nothing", () => {
  const [filter] = FILTERS.studies;
  if (filter === undefined) throw new Error("no filter");
  expect(checkerOf(filter, "20260131")({})).toBe("unstated");
  expect(checkerOf(filter, "20260131")({ "00080020": "20260131" })).toBe("unstated");
  expect(checkerOf(filter, "20260131")({ "00080020": element("StudyDate", undefined) })).toBe("unstated");
});

test("another number of a patient fits where the row states it", () => {
  const row = (...items: object[]) =>
    rowOf({
      PatientID: "MAIN",
      IssuerOfPatientID: "A",
      OtherPatientIDsSequence: items.map((item) => rowOf({ ...item })),
    });
  const filter = (word: string) =>
    FILTERS.studies.find((each) => each.word === word) as (typeof FILTERS.studies)[number];
  const other = row({ PatientID: "OTHER", IssuerOfPatientID: "B" });
  expect(checkerOf(filter("PatientID"), "OTHER")(other)).toBe("fits");
  expect(checkerOf(filter("IssuerOfPatientID"), "B")(other)).toBe("fits");
  expect(checkerOf(filter("PatientID"), "MAIN")(other)).toBe("fits");
  expect(checkerOf(filter("PatientID"), "THIRD")(other)).toBe("other");
  expect(checkerOf(filter("PatientID"), "OTHER")(row())).toBe("other");
});

describe("what it costs", () => {
  test.each(["a*", "a?", "??"])(
    "a pattern of a thousand signs %s over a value of ten thousand is done within 50 ms",
    (sign) => {
      const pattern = sign.repeat(500);
      const value = `${"a".repeat(9_999)}b`;
      const started = performance.now();
      expect(verdict("PatientID", `${pattern}c`, value)).toBe("other");
      expect(performance.now() - started).toBeLessThan(50);
    },
  );
});
