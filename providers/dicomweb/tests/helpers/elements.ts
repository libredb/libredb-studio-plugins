/** Rows as an archive sends them, written with the words of the elements. */
import type { JsonObject } from "../../src/answer";
import { numberOf } from "../../src/elements";

/** What is not a text, by its word. */
const TYPES: Readonly<Record<string, string>> = {
  PatientName: "PN",
  ReferringPhysicianName: "PN",
  PerformingPhysicianName: "PN",
  StudyDate: "DA",
  PatientBirthDate: "DA",
  PerformedProcedureStepStartDate: "DA",
  StudyTime: "TM",
  PerformedProcedureStepStartTime: "TM",
  StudyInstanceUID: "UI",
  SeriesInstanceUID: "UI",
  SOPInstanceUID: "UI",
  SOPClassUID: "UI",
  Modality: "CS",
  ModalitiesInStudy: "CS",
  PatientSex: "CS",
  BodyPartExamined: "CS",
  SeriesNumber: "IS",
  InstanceNumber: "IS",
};

/** The element `word` with `value`: one value or a list, and undefined for an empty element. */
export function element(word: string, value: unknown): JsonObject {
  const vr = TYPES[word] ?? "LO";
  if (value === undefined) return { vr };
  const values = Array.isArray(value) ? value : [value];
  return {
    vr,
    Value: vr === "PN" ? values.map((name) => (typeof name === "string" ? { Alphabetic: name } : name)) : values,
  };
}

export const rowOf = (values: Readonly<Record<string, unknown>>): JsonObject =>
  Object.fromEntries(Object.entries(values).map(([word, value]) => [numberOf(word) ?? word, element(word, value)]));

/** The study of this number, which has a UID of its own. */
export const study = (at: number, more: Readonly<Record<string, unknown>> = {}): JsonObject =>
  rowOf({ StudyInstanceUID: `2.25.9.${at}`, PatientID: `P-${at}`, ...more });

export const studies = (count: number, more: Readonly<Record<string, unknown>> = {}): readonly JsonObject[] =>
  Array.from({ length: count }, (_, at) => study(at + 1, more));
