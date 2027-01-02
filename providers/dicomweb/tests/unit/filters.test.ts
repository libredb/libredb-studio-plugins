/** The closed list of filters, and the one form of each value. */
import { describe, expect, test } from "bun:test";
import { hasWord, nameOf } from "../../src/elements";
import { DicomwebError } from "../../src/errors";
import { FILTERS, type Form, nearest } from "../../src/filters";
import { readRequest } from "../../src/request";
import type { SearchRoute } from "../../src/routes";

const PATHS: Readonly<Record<SearchRoute, string>> = {
  studies: "/studies",
  series: "/series",
  instances: "/instances",
  studySeries: "/studies/1.2/series",
  studyInstances: "/studies/1.2/instances",
  seriesInstances: "/studies/1.2/series/1.3/instances",
};
const ONE: Readonly<Record<Form, string>> = {
  date: "20260131",
  time: "090000-",
  uids: "1.2,1.3",
  whole: "3",
  code: "F",
  codes: "CT,MR",
  text: "MR-1",
  name: "Testa^*",
};

const ask = (path: string, query: string) => readRequest(`${path}?${query}`, "http://archive.test:80");
function refused(query: string, path = "/studies"): string {
  try {
    ask(path, query);
  } catch (error) {
    if (!(error instanceof DicomwebError)) throw error;
    expect(error.kind).toBe("refused-before-send");
    return error.message;
  }
  throw new Error(`${query} was taken`);
}

describe("the list", () => {
  test("has the filters of each level, and of what the path leaves open", () => {
    const counts = Object.entries(FILTERS).map(([route, filters]) => [route, filters.length]);
    expect(Object.fromEntries(counts)).toEqual({
      studies: 13,
      series: 23,
      instances: 26,
      studySeries: 11,
      studyInstances: 14,
      seriesInstances: 3,
    });
  });

  test.each(Object.keys(FILTERS) as SearchRoute[])(
    "each filter of %s is taken by its word and by its number",
    (route) => {
      for (const { word, number, form } of FILTERS[route]) {
        expect(hasWord(number)).toBe(true);
        expect(nameOf(number)).toBe(word);
        for (const name of [word, number, number.toLowerCase()]) {
          const { filters } = ask(PATHS[route], `${name}=${ONE[form]}`) as { filters: readonly { filter: object }[] };
          expect(filters[0]?.filter).toMatchObject({ word, number });
        }
      }
    },
  );
});

describe("a name outside of it", () => {
  test("is refused with what the search takes, since an archive may pass over it", () => {
    expect(refused("Manufacturer=x")).toBe(
      "A search of studies has no filter Manufacturer here, because an archive may pass over it and answer all studies. It takes StudyDate, StudyTime, AccessionNumber, ReferringPhysicianName, StudyDescription, PatientName, PatientID, IssuerOfPatientID, PatientBirthDate, PatientSex, StudyInstanceUID, StudyID and ModalitiesInStudy. Nothing was sent.",
    );
  });

  test.each([
    ["PatientNmae=x", "Did you mean PatientName?"],
    ["patientname=x", "Did you mean PatientName?"],
    ["patientid=x", "Did you mean PatientID?"],
  ])("%s is asked back", (query, question) => {
    expect(refused(query)).toContain(question);
  });

  test.each([
    ["Modality=CT", "/studies", "Modality is a filter of series. For studies write ModalitiesInStudy."],
    ["00080060=CT", "/studies", "00080060 is a filter of series. For studies write ModalitiesInStudy."],
    ["ModalitiesInStudy=CT", "/series", "ModalitiesInStudy is a filter of studies. For series write Modality."],
    [
      "ModalitiesInStudy=CT",
      "/studies/1.2/series/1.3/instances",
      "ModalitiesInStudy is a filter of studies. Search /studies.",
    ],
    [
      "SeriesDescription=x",
      "/studies",
      "SeriesDescription is a filter of series. Search /series, or /studies/<UID>/series.",
    ],
    [
      "InstanceNumber=1",
      "/series",
      "InstanceNumber is a filter of instances. Search /instances, or /studies/<UID>/instances.",
    ],
    ["PatientName=x", "/studies/1.2/series", "PatientName is a filter of studies. Search /studies."],
  ])("%s at %s is told where it belongs", (query, path, sentence) => {
    expect(refused(query, path)).toBe(`${sentence} Nothing was sent.`);
  });

  test("is not repeated where it is written as no element is, since it may hold a value", () => {
    for (const query of ["PatientName:Testa^Anna=1", "Testa^Anna=", "PatientName%3DTesta%5EAnna=", "Testa-4711=x"]) {
      const said = refused(query);
      expect(said).toStartWith("A search of studies has no filter of such a name here, because");
      expect(said).not.toMatch(/Testa|4711/);
    }
  });

  test.each(["RequestAttributesSequence.ScheduledProcedureStepID=x", "00091001=x", "constructor=x", "__proto__=x"])(
    "%s has the same sentence",
    (query) => {
      expect(refused(query, "/series")).toStartWith("A search of series has no filter ");
    },
  );

  test("is shown in a bounded length", () => {
    const said = refused(`${"x".repeat(500)}=1`);
    expect(said).toContain(`${"x".repeat(64)}...`);
    expect(nearest("x".repeat(65), ["PatientName"])).toBeUndefined();
  });
});

describe("a value", () => {
  const DATE = "StudyDate is a day as 20260131, or a span as 20260101-20260131, 20260101- or -20260131.";
  const TIME =
    "StudyTime is a span as 090000-120000, 090000- or -120000, since archives read a single time in different ways.";
  const UID = "StudyInstanceUID is a UID, or several with a comma between them: digits and dots, at most 64 of them.";
  const CODE = "PatientSex is one code of at most 16 letters and digits, such as F.";
  const CODES = "ModalitiesInStudy is a code, or several with a comma between them, such as CT,MR.";
  const COMMA = "PatientID takes no comma, which an archive may read as a list. Write ? in its place.";
  const AND = "PatientID takes no &, which an archive may read as the end of the value. Write ? in its place.";
  const LETTER = "PatientName needs a letter or a digit beside * and ?. An archive may answer everything then.";

  test.each([
    "StudyDate=20240229",
    "StudyDate=20260101-20260101",
    "StudyDate=-20260131",
    "StudyTime=000000-235959",
    "StudyTime=-120000",
    `StudyInstanceUID=1.2.${"3".repeat(60)}`,
    "PatientSex=O",
    "ModalitiesInStudy=CT",
    "PatientID=A*",
    "PatientID=?1",
    "PatientID=MY%3F2",
    "PatientName=*Anna*",
    "PatientName=%E5%B1%B1%E7%94%B0",
    "StudyDate=20260115&StudyTime=090000-100000",
  ])("%s is taken", (query) => {
    expect(ask("/studies", query).reads).toBe("search");
  });

  test.each([
    ["StudyDate=2026-01-31", DATE],
    ["StudyDate=20260230", DATE],
    ["StudyDate=20250229", DATE],
    ["StudyDate=202601", DATE],
    ["StudyDate=*", DATE],
    ["StudyDate=-", DATE],
    ["StudyDate=20260131-20260101", DATE],
    ["StudyDate=20260101-20260102-20260103", DATE],
    ["StudyDate=20260101,20260102", DATE],
    ["StudyTime=101530", TIME],
    ["StudyTime=240000-", TIME],
    ["StudyTime=096000-", TIME],
    ["StudyTime=0900-1000", TIME],
    ["StudyTime=120000-090000", TIME],
    ["StudyInstanceUID=1.2,", UID],
    ["StudyInstanceUID=*", UID],
    ["PatientSex=F,M", CODE],
    ["PatientSex=*", CODE],
    ["ModalitiesInStudy=CT,", CODES],
    ["ModalitiesInStudy=CT,%20MR", CODES],
    ["ModalitiesInStudy=C*", CODES],
    ["PatientID=MY,2", COMMA],
    ["PatientID=MY%2C2", COMMA],
    ["PatientID=MY%262", AND],
    ["PatientID=*%26limit%3D2", AND],
    ["PatientName=Head%20%26%20Neck*", "PatientName takes no &"],
    ["PatientName=*", LETTER],
    ["PatientName=%5E", LETTER],
    ["PatientName=?*?", LETTER],
    ["PatientName=", "PatientName has no value. An archive may answer everything then."],
    ["PatientID=%20A", "PatientID has a blank at an end of its value, which archives read in different ways."],
    ["PatientID=A%20", "PatientID has a blank at an end of its value"],
    ["PatientID=A%5CB", "PatientID takes no backslash and no control character."],
    ["PatientID=A%00B", "PatientID takes no backslash and no control character."],
    ["StudyDate=20260101&StudyDate=20260102", "StudyDate stands twice. Write a span as 20260101-20260131."],
    ["StudyDate=20260101&00080020=20260102", "StudyDate stands twice."],
    ["PatientID=A&PatientID=B", "PatientID stands twice."],
    [
      "StudyDate=20260101-20260131&StudyTime=090000-100000",
      "An archive may read StudyDate and StudyTime together as one span from the first day's time to the last day's. Name one day with the hours, or the days alone.",
    ],
    ["StudyTime=090000-&StudyDate=20260101-", "An archive may read StudyDate and StudyTime together"],
  ])("%s is refused", (query, sentence) => {
    expect(refused(query)).toStartWith(sentence);
  });

  test("of a whole number has no zero in front and no more than twelve digits", () => {
    for (const value of ["0", "7", "-3", "999999999999"]) expect(ask("/series", `SeriesNumber=${value}`)).toBeDefined();
    for (const value of ["03", "3.0", "-0", "+3", "1234567890123", "3,4"]) {
      expect(refused(`SeriesNumber=${value}`, "/series")).toStartWith("SeriesNumber is a whole number, such as 3.");
    }
  });

  test("of the other pair of day and time is held to the same rule", () => {
    const query = "PerformedProcedureStepStartDate=20260101-20260131&PerformedProcedureStepStartTime=090000-";
    expect(refused(query, "/series")).toStartWith("An archive may read PerformedProcedureStepStartDate and");
  });

  test("is repeated in no refusal", () => {
    for (const query of ["PatientName=Testa^Anna%5C", "PatientID=Testa,Anna", "StudyDate=Testa", "NoFilter=Testa"]) {
      expect(refused(query)).not.toContain("Testa");
    }
  });
});
