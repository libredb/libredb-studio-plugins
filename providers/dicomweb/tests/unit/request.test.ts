/** The editor's text as one of nine requests, and every other text as a refusal that says what to write. */
import { describe, expect, test } from "bun:test";
import { DicomwebError } from "../../src/errors";
import { readRequest, type SearchRequest } from "../../src/request";

const ADDRESS = "https://archive.test:443/dicom-web";
const read = (text: string) => readRequest(text, ADDRESS);
const search = (text: string): SearchRequest => {
  const request = read(text);
  if (request.reads !== "search") throw new Error("expected a search");
  return request;
};

function refused(text: string): string {
  try {
    read(text);
  } catch (error) {
    if (!(error instanceof DicomwebError)) throw error;
    expect(error.kind).toBe("refused-before-send");
    expect(error.message).toEndWith(" Nothing was sent.");
    return error.message.slice(0, -" Nothing was sent.".length);
  }
  throw new Error(`${text} was taken`);
}

describe("a path", () => {
  test.each([
    ["/studies", "studies", {}],
    ["/series", "series", {}],
    ["/instances", "instances", {}],
    ["/studies/1.2/series", "studySeries", { study: "1.2" }],
    ["/studies/1.2/instances", "studyInstances", { study: "1.2" }],
    ["/studies/1.2/series/1.3/instances", "seriesInstances", { study: "1.2", series: "1.3" }],
    ["/studies/1.2/metadata", "studyMetadata", { study: "1.2" }],
    ["/studies/1.2/series/1.3/metadata", "seriesMetadata", { study: "1.2", series: "1.3" }],
    [
      "/studies/1.2/series/1.3/instances/1.4/metadata",
      "instanceMetadata",
      { study: "1.2", series: "1.3", instance: "1.4" },
    ],
  ])("%s is one of the nine, with GET or without, with its slash or without", (path, route, uids) => {
    for (const text of [path, `GET ${path}`, path.slice(1), `  GET   ${path}  `, `${ADDRESS}${path}`]) {
      expect(read(text)).toMatchObject({ route, uids, hides: Object.values(uids) });
    }
  });

  const IMAGES = "This would fetch the images themselves, which this package does not.";
  const BYTES = "Images and their bytes are not read.";
  const FORMS = "Write a search or metadata: /studies, /series, /instances,";
  test.each([
    ["/studies/1.2", IMAGES],
    ["/studies/1.2/series/1.3", IMAGES],
    ["/studies/1.2/series/1.3/instances/1.4", IMAGES],
    ["/studies/1.2/series/1.3/instances/1.4/frames/1", BYTES],
    ["/studies/1.2/series/1.3/instances/1.4/frames/1,2", BYTES],
    ["/studies/1.2/rendered", BYTES],
    ["/studies/1.2/series/1.3/thumbnail", BYTES],
    ["/studies/1.2/series/1.3/instances/1.4/bulkdata/7FE00010", BYTES],
    ["/studies/x y/series", "A UID holds digits and dots alone, at most 64 of them,"],
    ["/studies/../series", "A UID holds digits and dots alone"],
    ["/studies/1.2%2F3/series", "A UID holds digits and dots alone"],
    ["/studies//series", "A UID holds digits and dots alone"],
    ["/workitems", FORMS],
    ["/patients", FORMS],
    ["/series/1.3/instances", FORMS],
    ["/series/1.3", FORMS],
    ["/studies/", "This would fetch the images themselves"],
    ["/Studies", FORMS],
    ["/constructor", FORMS],
    ["/", FORMS],
    ["?limit=1", FORMS],
    ["/metadata", FORMS],
  ])("%s is refused", (path, sentence) => {
    expect(refused(path)).toStartWith(sentence);
  });

  test("of metadata takes no parameters", () => {
    expect(refused("/studies/1.2/metadata?x=1")).toBe(
      "Metadata takes no parameters. To choose elements, search the instances with includefield.",
    );
  });
});

describe("a text", () => {
  test("goes over several lines, with comments and blank ones between them", () => {
    const text = [
      "# What came in January",
      "GET /studies",
      "  ?StudyDate=20260101-20260131",
      "",
      "  # of two kinds",
      "  &ModalitiesInStudy=CT,MR\r",
      "&limit=20",
    ].join("\n");
    expect(search(text)).toMatchObject({
      route: "studies",
      query: "StudyDate=20260101-20260131&ModalitiesInStudy=CT,MR",
      limit: 20,
      offset: 0,
      fuzzy: false,
      hides: ["20260101-20260131", "CT,MR"],
    });
  });

  test.each([
    ["", "Write one request, such as GET /studies?PatientID=..."],
    ["# nothing but a comment\n", "Write one request"],
    ["GET", "Write a search or metadata"],
    ["GET /studies\nGET /series", "A request is one line."],
    ["GET /studies?limit=1\n?offset=1", "A request is one line."],
    ["GET /studies\n?limit=1\n?offset=1", "A request is one line."],
    ["DELETE /studies/1.2", "Only GET is taken: this package reads and writes nothing."],
    ["POST /studies", "Only GET is taken"],
    ["GET /studies?limit", "Each parameter is written as name=value"],
    ["GET /studies?=1", "Each parameter is written as name=value"],
    ["GET /studies?PatientName=100%", "A % in an address starts an escape"],
    [`GET /studies?${"a=b&".repeat(101)}`, "A search has at most 100 parameters."],
    [`GET /studies?PatientID=${"x".repeat(65_536)}`, "A request has at most 65,536 characters."],
  ])("%p is refused", (text, sentence) => {
    expect(refused(text)).toStartWith(sentence);
  });

  test("of an address longer than 8,000 characters is refused, whatever it is written with", () => {
    const uids = (count: number) => Array.from({ length: count }, (_, at) => `1.2.${10_000 + at}`).join(",");
    expect(search(`/studies?StudyInstanceUID=${uids(700)}`).query.length).toBeGreaterThan(6_900);
    expect(refused(`/studies?StudyInstanceUID=${uids(900)}`)).toBe(
      "This request is longer than 8,000 characters as an address. Name fewer filters or UIDs.",
    );
    expect(refused(`/studies?PatientName=${"ş".repeat(1_400)}`)).toContain("longer than 8,000");
  });
});

describe("the parameters", () => {
  test("go out in one order, each value escaped, a filter by the name it was typed with", () => {
    const text =
      "/studies?limit=5&includefield=PatientAge,00101030&00100010=%C3%96rnek%5E*&offset=3&fuzzymatching=false&0020000d=1.2";
    expect(search(text)).toMatchObject({
      query: "00100010=%C3%96rnek%5E*&0020000D=1.2&includefield=PatientAge,00101030&fuzzymatching=false",
      fields: ["PatientAge", "00101030"],
      fuzzy: false,
      limit: 5,
      offset: 3,
    });
  });

  test("keep a plus sign as one", () => {
    expect(search("/studies?PatientName=Anna+Maria*").filters[0]?.value).toBe("Anna+Maria*");
    expect(search("/studies?PatientName=Anna+Maria*").query).toBe("PatientName=Anna%2BMaria*");
  });

  const LIMIT = "limit is a whole number from 1 to 1,000,000, since an archive may answer everything for 0.";
  const OFFSET = "offset is a whole number from 0 to 1,000,000.";
  test.each([
    ["limit=0", LIMIT],
    ["limit=-1", LIMIT],
    ["limit=1e3", LIMIT],
    ["limit=", LIMIT],
    ["limit=1000001", LIMIT],
    ["offset=x", OFFSET],
    ["offset=1000001", OFFSET],
    ["limit=1&limit=2", "limit stands twice."],
    ["includefield=PatientAge&includefield=all", "includefield stands twice."],
    ["fuzzymatching=yes", "fuzzymatching is true or false."],
    ["includefield=Nonsense", "includefield takes all, the words of the standard such as PatientAge,"],
    ["includefield=PatientAge,", "includefield takes all"],
    ["includefield=Nonsense,x", "includefield takes all"],
    ["includefield=00400275.00400009", "includefield takes all"],
    [
      "orderby=StudyDate",
      "orderby is not sent: an archive may pass over it. An archive answers in an order of its own.",
    ],
    ["emptyvaluematching=true", "emptyvaluematching is not sent"],
    ["multiplevaluematching=true", "multiplevaluematching is not sent"],
  ])("%s is refused", (query, sentence) => {
    expect(refused(`/studies?${query}`)).toStartWith(sentence);
  });

  test("of includefield are not repeated where they are written as no element is, since one may hold a value", () => {
    for (const sign of ["?", ";", "|", "%26"]) {
      const said = refused(`/studies?includefield=PatientAge${sign}PatientName=Testa^Anna`);
      expect(said).toEndWith("with a comma between them. One is none of these.");
      expect(said).not.toContain("Testa");
    }
    expect(refused("/studies?includefield=Nonsense")).toContain("Nonsense is none of these.");
  });

  test("of which one has no = say what stands for an &", () => {
    expect(refused("/studies?StudyDescription=Head & neck")).toBe(
      "Each parameter is written as name=value, with ? for an & in a value.",
    );
  });

  test("take a private element by its number, and every element", () => {
    expect(search("/instances?includefield=00091001,all").fields).toEqual(["00091001", "all"]);
  });
});

describe("a pasted address", () => {
  test("of the connection's own is read behind its base path", () => {
    expect(search("https://ARCHIVE.test/dicom-web/studies?PatientID=MR-1").query).toBe("PatientID=MR-1");
  });

  test.each([
    "https://other.test/dicom-web/studies",
    "http://archive.test/dicom-web/studies",
    "https://archive.test:8042/dicom-web/studies",
    "https://archive.test/dicom-web2/studies",
    "https://archive.test/studies",
    "https://user@archive.test/dicom-web/studies",
  ])("of %s is refused, without a word of it", (address) => {
    expect(refused(address)).toBe(
      "This address is not the one of this connection. Write what stands behind the base path, such as /studies?PatientName=...",
    );
  });
});
