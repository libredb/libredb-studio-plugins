/** The table of words: both ways through it, and the rule its generator follows. */
import { describe, expect, test } from "bun:test";
import { elementLines, moduleText } from "../../scripts/generate-dicom-elements";
import { hasWord, nameOf, numberOf } from "../../src/elements";
import { ELEMENT_LINES } from "../../src/elements.generated";

describe("an element", () => {
  test.each([
    ["00100010", "PatientName"],
    ["0020000D", "StudyInstanceUID"],
    ["7FE00010", "PixelData"],
    // Retired long ago, and in the files of that time.
    ["00080001", "LengthToEnd"],
  ])("%s is %s, both ways", (number, word) => {
    expect(nameOf(number)).toBe(word);
    expect(numberOf(word)).toBe(number);
    expect(numberOf(number.toLowerCase())).toBe(number);
    expect(hasWord(number)).toBe(true);
  });

  test("of a group that repeats keeps its number beside the word", () => {
    expect(nameOf("60020010")).toBe("OverlayRows (60020010)");
    expect(nameOf("60020011")).toBe("OverlayColumns (60020011)");
    expect(nameOf("6002FFFF")).toBe("6002FFFF");
    // The word alone is no one element.
    expect(numberOf("OverlayRows")).toBeUndefined();
  });

  test.each(["00091001", "0009100A", "00100011"])("%s has no word and is called by its number", (number) => {
    expect(nameOf(number)).toBe(number);
    expect(hasWord(number)).toBe(false);
  });

  test.each(["patientname", "Patient Name", "0010001", "001000100", "0010,0010", "", "constructor", "__proto__"])(
    "%j names none",
    (name) => {
      expect(numberOf(name)).toBeUndefined();
    },
  );
});

describe("the table", () => {
  const lines = ELEMENT_LINES.split("\n");

  test("has one line for each element, by number, each word once", () => {
    expect(lines).toHaveLength(5_014);
    expect(lines).toEqual(lines.toSorted());
    expect(new Set(lines.map((line) => line.slice(9))).size).toBe(lines.length);
    for (const line of lines) expect(line).toMatch(/^(?:[0-9A-F]{8}|60xx[0-9A-F]{4}) [A-Za-z][A-Za-z0-9]*$/);
  });

  test("has no private element, whose group is odd", () => {
    expect(lines.filter((line) => Number.parseInt(line[3] as string, 16) % 2 === 1)).toEqual([]);
  });
});

describe("the generator", () => {
  const dictionary = (
    elements: string,
    repeated = "    '60xx0010': ('US', '1', \"Overlay Rows\", '', 'OverlayRows'),",
  ) =>
    `"""a comment"""\n\nDicomDictionary: dict[int, tuple[str]] = {\n${elements}\n}\n\nRepeatersDictionary: dict[str, tuple[str]] = {\n${repeated}\n}\n`;
  const line = (number: string, word: string, retired = "") =>
    `    0x${number}: ('UL', '1', "A (name), 'quoted'", '${retired}', '${word}'),`;

  test("keeps the elements of a file, retired ones too, and the overlays that are not", () => {
    const elements = [
      line("00020010", "TransferSyntaxUID"),
      line("00100020", "Second"),
      line("00080001", "First", "Retired"),
    ];
    const repeated = [
      "    '002031xx': ('CS', '1-n', \"Source Image IDs\", 'Retired', 'SourceImageIDs'),",
      "    '60xx0012': ('US', '1', \"Overlay Planes\", 'Retired', 'OverlayPlanes'),",
      "    '60xx0010': ('US', '1', \"Overlay Rows\", '', 'OverlayRows'),",
    ];
    expect(elementLines(dictionary([...elements, line("00189445", "")].join("\n"), repeated.join("\n")))).toEqual([
      "00080001 First",
      "00100020 Second",
      "60xx0010 OverlayRows",
    ]);
  });

  test("fails on a word that stands twice, a line of another form and a dictionary that is not there", () => {
    expect(() => elementLines(dictionary([line("00080001", "Same"), line("00080002", "Same")].join("\n")))).toThrow(
      "Same stands for 00080001 and for 00080002",
    );
    expect(() => elementLines(dictionary("    0x00080001: something,"))).toThrow("has another form");
    expect(() => elementLines("")).toThrow("has no DicomDictionary");
  });

  test("writes a module of one text", () => {
    expect(moduleText(["00080001 First", "00100020 Second"])).toContain("`00080001 First\n00100020 Second`;");
  });
});
