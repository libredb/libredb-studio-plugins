/**
 * The filters of a search, and what each of their values may be.
 *
 * An archive states nowhere which filters it takes, and one may pass over a filter it does not know and answer every
 * study. So the list is closed: it holds the filters that the measured archives use alike at each level. A value has to
 * have the one form they read alike as well, since an archive may take another writing for no filter at all, or for one
 * that fits nothing. A refused search is never sent.
 */
import { numberOf } from "./elements";
import { notSent } from "./errors";
import { isUid, type SearchRoute } from "./routes";
import { namedElement, shownName } from "./shown";

export type Form = "date" | "time" | "uids" | "whole" | "code" | "codes" | "text" | "name";

export interface Filter {
  readonly word: string;
  readonly number: string;
  readonly form: Form;
}

const filter = (word: string, form: Form): Filter => {
  const number = numberOf(word);
  if (number === undefined) throw new Error(`${word} is no element`);
  return { word, number, form };
};

const OF_A_STUDY: readonly Filter[] = [
  filter("StudyDate", "date"),
  filter("StudyTime", "time"),
  filter("AccessionNumber", "text"),
  filter("ReferringPhysicianName", "name"),
  filter("StudyDescription", "text"),
  filter("PatientName", "name"),
  filter("PatientID", "text"),
  filter("IssuerOfPatientID", "text"),
  filter("PatientBirthDate", "date"),
  filter("PatientSex", "code"),
  filter("StudyInstanceUID", "uids"),
  filter("StudyID", "text"),
];
const MODALITIES = filter("ModalitiesInStudy", "codes");
const MODALITY = filter("Modality", "codes");
const OF_A_SERIES: readonly Filter[] = [
  MODALITY,
  filter("InstitutionName", "text"),
  filter("StationName", "text"),
  filter("SeriesDescription", "text"),
  filter("InstitutionalDepartmentName", "text"),
  filter("PerformingPhysicianName", "name"),
  filter("BodyPartExamined", "code"),
  filter("SeriesInstanceUID", "uids"),
  filter("SeriesNumber", "whole"),
  filter("PerformedProcedureStepStartDate", "date"),
  filter("PerformedProcedureStepStartTime", "time"),
];
const OF_AN_INSTANCE: readonly Filter[] = [
  filter("SOPClassUID", "uids"),
  filter("SOPInstanceUID", "uids"),
  filter("InstanceNumber", "whole"),
];

/** The filters each search takes. Below a study or a series, what the path names is no filter any more. */
export const FILTERS: Readonly<Record<SearchRoute, readonly Filter[]>> = Object.freeze({
  studies: [...OF_A_STUDY, MODALITIES],
  series: [...OF_A_STUDY, ...OF_A_SERIES],
  instances: [...OF_A_STUDY, ...OF_A_SERIES, ...OF_AN_INSTANCE],
  studySeries: OF_A_SERIES,
  studyInstances: [...OF_A_SERIES, ...OF_AN_INSTANCE],
  seriesInstances: OF_AN_INSTANCE,
});

/** What a search finds, as a sentence names it. */
export const FINDS: Readonly<Record<SearchRoute, string>> = Object.freeze({
  studies: "studies",
  series: "series",
  instances: "instances",
  studySeries: "series",
  studyInstances: "instances",
  seriesInstances: "instances",
});

/** Each filter where it belongs, for one that is asked for elsewhere. */
const HOMES = [
  { of: "studies", all: [...OF_A_STUDY, MODALITIES], where: "/studies" },
  { of: "series", all: OF_A_SERIES, where: "/series, or /studies/<UID>/series" },
  { of: "instances", all: OF_AN_INSTANCE, where: "/instances, or /studies/<UID>/instances" },
] as const;

const MAX_COMPARED = 64;
/** How many changes of one character lead from one text to another. */
function distance(from: string, to: string): number {
  let row = Array.from({ length: to.length + 1 }, (_, at) => at);
  for (const [at, character] of [...from].entries()) {
    const next = [at + 1];
    for (let right = 1; right <= to.length; right += 1) {
      const changed = (row[right - 1] as number) + (to[right - 1] === character ? 0 : 1);
      next.push(Math.min(changed, (row[right] as number) + 1, (next[right - 1] as number) + 1));
    }
    row = next;
  }
  return row[to.length] as number;
}

/** The word of `words` that is written nearly as `name` is. */
export function nearest(name: string, words: readonly string[]): string | undefined {
  if (name.length > MAX_COMPARED) return undefined;
  const near = words.map((each) => [distance(name.toLowerCase(), each.toLowerCase()), each] as const);
  return near.filter(([far]) => far <= 2).toSorted(([left], [right]) => left - right)[0]?.[1];
}

const list = (words: readonly string[]): string => `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

const isNamed = ({ word, number }: Filter, name: string): boolean => name === word || name.toUpperCase() === number;

/** Refuses a name that is no filter of the search `route`, with what was most likely meant. */
function refusedName(route: SearchRoute, name: string): never {
  const words = FILTERS[route].map(({ word }) => word);
  const finds = FINDS[route];
  const home = HOMES.find(({ all }) => all.some((each) => isNamed(each, name)));
  if (home !== undefined) {
    const isOne = isNamed(MODALITY, name) || isNamed(MODALITIES, name);
    const other = isNamed(MODALITY, name) ? MODALITIES.word : MODALITY.word;
    const instead = isOne && words.includes(other) ? `For ${finds} write ${other}.` : `Search ${home.where}.`;
    throw notSent(`${shownName(name)} is a filter of ${home.of}. ${instead}`);
  }
  const meant = nearest(name, words);
  const question = meant === undefined ? "" : ` Did you mean ${meant}?`;
  throw notSent(
    `A search of ${finds} has no filter ${namedElement(name) ?? "of such a name"} here, because an archive may pass over it and answer all ${finds}.${question} It takes ${list(words)}.`,
  );
}

const DAY = /^(\d{4})(\d{2})(\d{2})$/;
const SECOND = /^(?:[01]\d|2[0-3])[0-5]\d[0-5]\d$/;
const WHOLE = /^(?:0|-?[1-9]\d{0,11})$/;
const CODE = /^[A-Za-z0-9 _]{1,16}$/;
const ONE_OF_CODES = /^[A-Za-z0-9_]{1,16}$/;

/** Whether `text` is a day of the calendar. */
function isDay(text: string): boolean {
  const [, year, month, day] = DAY.exec(text) ?? [];
  const date = new Date(`${year}-${month}-${day}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.getUTCDate() === Number(day);
}

/** Whether `value` is a span whose ends are each one `isOne`, in their order. One end may be open. */
function isSpan(value: string, isOne: (text: string) => boolean): boolean {
  const [from = "", to = "", ...rest] = value.split("-");
  const ends = [from, to].filter((end) => end !== "");
  return value.includes("-") && rest.length === 0 && ends.length > 0 && ends.every(isOne) && !(to !== "" && from > to);
}

/** What the values of each form look like, and whether one does. */
const FORMS: Readonly<Record<Exclude<Form, "text" | "name">, readonly [is: (value: string) => boolean, says: string]>> =
  {
    date: [
      (value) => isDay(value) || isSpan(value, isDay),
      "is a day as 20260131, or a span as 20260101-20260131, 20260101- or -20260131.",
    ],
    time: [
      (value) => isSpan(value, (text) => SECOND.test(text)),
      "is a span as 090000-120000, 090000- or -120000, since archives read a single time in different ways.",
    ],
    uids: [
      (value) => value.split(",").every(isUid),
      "is a UID, or several with a comma between them: digits and dots, at most 64 of them.",
    ],
    whole: [(value) => WHOLE.test(value), "is a whole number, such as 3."],
    code: [(value) => CODE.test(value), "is one code of at most 16 letters and digits, such as F."],
    codes: [
      (value) => value.split(",").every((each) => ONE_OF_CODES.test(each)),
      "is a code, or several with a comma between them, such as CT,MR.",
    ],
  };

/** Refuses a value that archives may read in different ways. */
function checkValue({ word, form }: Filter, value: string): void {
  if (value === "") throw notSent(`${word} has no value. An archive may answer everything then.`);
  if (value.trim() !== value)
    throw notSent(`${word} has a blank at an end of its value, which archives read in different ways.`);
  if (/[\p{Cc}\\]/u.test(value)) throw notSent(`${word} takes no backslash and no control character.`);
  if (form !== "text" && form !== "name") {
    const [is, says] = FORMS[form];
    if (!is(value)) throw notSent(`${word} ${says}`);
    return;
  }
  if (value.includes(",")) {
    throw notSent(`${word} takes no comma, which an archive may read as a list. Write ? in its place.`);
  }
  if (value.includes("&")) {
    throw notSent(`${word} takes no &, which an archive may read as the end of the value. Write ? in its place.`);
  }
  if (!/[\p{L}\p{N}]/u.test(value)) {
    throw notSent(`${word} needs a letter or a digit beside * and ?. An archive may answer everything then.`);
  }
}

/** The filter `name` of the search `route` with `value`, both checked. */
export function filterOf(route: SearchRoute, name: string, value: string): Filter {
  const found = FILTERS[route].find((each) => isNamed(each, name));
  if (found === undefined) refusedName(route, name);
  checkValue(found, value);
  return found;
}

const TIMES = [
  ["StudyDate", "StudyTime"],
  ["PerformedProcedureStepStartDate", "PerformedProcedureStepStartTime"],
] as const;

/** Refuses filters that archives read in different ways beside each other. */
export function checkTogether(filters: readonly { readonly filter: Filter; readonly value: string }[]): void {
  const values = new Map<string, string>();
  for (const {
    filter: { word, form },
    value,
  } of filters) {
    if (values.has(word)) {
      throw notSent(`${word} stands twice.${form === "date" ? " Write a span as 20260101-20260131." : ""}`);
    }
    values.set(word, value);
  }
  for (const [date, time] of TIMES) {
    if (values.has(time) && values.get(date)?.includes("-") === true) {
      throw notSent(
        `An archive may read ${date} and ${time} together as one span from the first day's time to the last day's. Name one day with the hours, or the days alone.`,
      );
    }
  }
}
