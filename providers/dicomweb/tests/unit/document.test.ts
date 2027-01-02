/** What the package's document states that a program can hold it to: its patterns for masking, and its filters. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ELEMENT_LINES } from "../../src/elements.generated";
import { FILTERS } from "../../src/filters";

const DOCUMENT = readFileSync(path.join(import.meta.dir, "../../docs/dicomweb.md"), "utf8");
/** What stands under the heading `title`. */
const section = (title: string): string => DOCUMENT.split(`\n## ${title}\n`)[1]?.split("\n## ")[0] ?? "";
const WORDS = ELEMENT_LINES.split("\n").map((line) => line.slice(9));

test("the patterns for masking reach the elements that name a person, each by its whole name", () => {
  const [, block = ""] = /```text\n([\s\S]+?)\n```/.exec(section("Masking")) ?? [];
  // Studio holds a pattern against the whole name of a column, in any case.
  const patterns = block.split("\n").map((pattern) => new RegExp(`^(?:${pattern})$`, "i"));
  const masked = new Set(WORDS.filter((word) => patterns.some((pattern) => pattern.test(word))));
  expect(patterns).toHaveLength(8);
  for (const pattern of patterns) expect(WORDS.some((word) => pattern.test(word))).toBe(true);
  const ofPersons = [
    ...["PatientName", "PatientID", "PatientBirthDate", "PatientAddress", "PatientTelephoneNumbers", "PatientComments"],
    ...["OtherPatientIDs", "OtherPatientIDsSequence", "OtherPatientNames", "IssuerOfPatientID"],
    ...["ReferringPhysicianName", "PerformingPhysicianName", "NameOfPhysiciansReadingStudy", "OperatorsName"],
    ...["RequestingPhysician", "PhysiciansOfRecord", "ReferringPhysicianTelephoneNumbers", "ResponsiblePerson"],
    ...["PersonName", "PersonAddress", "AccessionNumber", "StudyID"],
  ];
  expect(ofPersons.filter((word) => !masked.has(word))).toEqual([]);
  expect(
    ["StudyDate", "StudyInstanceUID", "Modality", "ImagePositionPatient"].filter((word) => masked.has(word)),
  ).toEqual([]);
});

test("every filter stands in its table, and no other word does", () => {
  const rows = section("Filters")
    .split("\n")
    .filter((line) => line.startsWith("| ") && line.includes("`"));
  const stated = new Set(
    rows
      .slice(0, 4)
      .join()
      .match(/(?<=`)[A-Z][A-Za-z]+(?=`)/g),
  );
  const taken = new Set(Object.values(FILTERS).flatMap((filters) => filters.map(({ word }) => word)));
  expect([...stated].toSorted()).toEqual([...taken].toSorted());
});
