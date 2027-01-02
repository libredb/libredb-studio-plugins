/** Studies, series and instances as rows: what each element shows, and that none is changed or left out unsaid. */
import { describe, expect, test } from "bun:test";
import { BATCH_MAX_BYTES, type JsonCellText } from "@libredb/provider-sdk/calls";
import { type JsonObject, parseWritten } from "../../src/answer";
import { createColumns } from "../../src/columns";
import { numberOf } from "../../src/elements";
import { cellsOf } from "../../src/rows";
import { elementsOf } from "../../src/values";

/** The elements of an answer's row, written as their JSON by their number or their word. */
const row = (json: string): JsonObject => {
  const elements = Object.entries(parseWritten(json) as JsonObject);
  return elementsOf(Object.fromEntries(elements.map(([name, element]) => [numberOf(name) ?? name, element])));
};

/** The cells of `rows` by their column, with the texts of those whose numbers are shown as texts. */
function shown(rows: readonly JsonObject[], weight = 0) {
  const columns = createColumns();
  const names = columns.add(rows).map(({ name }) => name);
  const texts: JsonCellText[] = [];
  const textPlaces = new Set<number>();
  const cells = cellsOf(rows, { names, firstRow: 0, weight, texts, textPlaces });
  return { names, cells, texts, textPlaces: [...textPlaces] };
}

describe("an element", () => {
  test.each<[string, string, unknown]>([
    ["of one value is the value", '{"vr":"LO","Value":["MR-1"]}', "MR-1"],
    ["of several is a list, with its empty ones", '{"vr":"CS","Value":["CT",null,"MR"]}', ["CT", null, "MR"]],
    ["without a value is none", '{"vr":"LO"}', null],
    ["with an empty list is none", '{"vr":"LO","Value":[]}', null],
    ["that is a day is as it was sent", '{"vr":"DA","Value":["20260115"]}', "20260115"],
    ["that is a whole number as a text stays one", '{"vr":"IS","Value":["3"]}', "3"],
    [
      "that is a name has its three spellings in one text",
      '{"vr":"PN","Value":[{"Phonetic":"やまだ^たろう","Alphabetic":"Yamada^Tarou","Ideographic":"山田^太郎"}]}',
      "Yamada^Tarou=山田^太郎=やまだ^たろう",
    ],
    ["that is a name in one spelling has no sign behind it", '{"vr":"PN","Value":[{"Alphabetic":"A^B"}]}', "A^B"],
    [
      "that is a name without the first spelling keeps its place",
      '{"vr":"PN","Value":[{"Ideographic":"山田"}]}',
      "=山田",
    ],
    ["that is several names is a list", '{"vr":"PN","Value":[{"Alphabetic":"A"},{"Alphabetic":"B"}]}', ["A", "B"]],
    [
      "that is a name with anything else is as it was sent",
      '{"vr":"PN","Value":[{"Alphabetic":"A","Other":1}]}',
      { Alphabetic: "A", Other: 1 },
    ],
    [
      "of bytes is their size",
      `{"vr":"OB","InlineBinary":"${Buffer.alloc(1_229).toString("base64")}"}`,
      "(bytes, 1.2 KB)",
    ],
    [
      "of bytes left in the archive says so",
      '{"vr":"OW","BulkDataURI":"http://elsewhere.test/1"}',
      "(bytes in the archive, not read)",
    ],
    [
      "of a long text left in the archive says so",
      '{"vr":"UT","BulkDataURI":"http://elsewhere.test/1"}',
      "(text in the archive, not read)",
    ],
    ["that is not finite is its word", '{"vr":"FD","Value":[NaN]}', "NaN"],
    ["that is no object is as it was sent", '"odd"', "odd"],
  ])("%s", (_what, element, value) => {
    expect(row(`{"PatientName":${element}}`)).toEqual({ PatientName: value });
  });

  test("keeps every digit, by itself, in a list and in a sequence", () => {
    const rows = [
      row(
        '{"PixelSpacing":{"vr":"DS","Value":[0.70,0.70]},"SliceThickness":{"vr":"DS","Value":[6.30]},"Rows":{"vr":"US","Value":[512]},"ReferencedImageSequence":{"vr":"SQ","Value":[{"00180050":{"vr":"DS","Value":[1.0e-3]}}]}}',
      ),
    ];
    const { names, cells, texts } = shown(rows);
    expect(names).toEqual(["PixelSpacing", "SliceThickness", "Rows", "ReferencedImageSequence"]);
    expect(cells[0]).toEqual([["0.70", "0.70"], "6.30", 512, [{ SliceThickness: "1.0e-3" }]]);
    expect(texts).toEqual([
      { row: 0, column: 0, text: "[0.70,0.70]" },
      { row: 0, column: 3, text: '[{"SliceThickness":1.0e-3}]' },
    ]);
  });
});

describe("a sequence", () => {
  test("has the words and the rules of a row in each of its items", () => {
    const inner = '{"00080100":{"vr":"SH","Value":["121311"]},"00100010":{"vr":"PN","Value":[{"Alphabetic":"A^B"}]}}';
    const json = `{"ReferencedImageSequence":{"vr":"SQ","Value":[{"00081199":{"vr":"SQ","Value":[${inner}]},"00091001":{"vr":"OB","BulkDataURI":"http://elsewhere.test"}},{}]}}`;
    expect(row(json)).toEqual({
      ReferencedImageSequence: [
        {
          ReferencedSOPSequence: [{ CodeValue: "121311", PatientName: "A^B" }],
          "00091001": { vr: "OB", BulkDataURI: "(bytes in the archive, not read)" },
        },
        {},
      ],
    });
  });

  test("of one item is a list still", () => {
    expect(row('{"ReferencedImageSequence":{"vr":"SQ","Value":[{}]}}')).toEqual({ ReferencedImageSequence: [{}] });
  });
});

describe("an element without a word", () => {
  test.each<[string, string, unknown]>([
    [
      "keeps its type beside its value",
      '{"vr":"LO","Value":["a private text"]}',
      { vr: "LO", Value: ["a private text"] },
    ],
    ["has its bytes as their size", '{"vr":"OB","InlineBinary":"AAAA"}', { vr: "OB", InlineBinary: "(bytes, 3 B)" }],
    [
      "has its sequence with words inside",
      '{"vr":"SQ","Value":[{"00100020":{"vr":"LO","Value":["x"]}}]}',
      { vr: "SQ", Value: [{ PatientID: "x" }] },
    ],
    ["is there without a value", '{"vr":"UN"}', { vr: "UN" }],
  ])("%s, under its number", (_what, element, value) => {
    expect(row(`{"00091001":${element}}`)).toEqual({ "00091001": value });
  });

  test("of an overlay has its word and its number", () => {
    expect(row('{"60020010":{"vr":"US","Value":[8]}}')).toEqual({ "OverlayRows (60020010)": 8 });
  });

  test("and one with members of its own is shown whole, without the address of its bytes", () => {
    const element = '{"vr":"OW","BulkDataURI":"http://elsewhere.test/1","Value":[1]}';
    expect(row(`{"PixelData":${element},"PatientID":{"vr":"LO","Value":["x"],"note":"y"}}`)).toEqual({
      PixelData: { vr: "OW", BulkDataURI: "(bytes in the archive, not read)", Value: [1] },
      PatientID: { vr: "LO", Value: ["x"], note: "y" },
    });
  });

  test("of any name is a column of its own", () => {
    const { names, cells } = shown([row('{"__proto__":{"vr":"LO"},"constructor":{"vr":"LO"}}')]);
    expect([names, cells]).toEqual([["__proto__", "constructor"], [[{ vr: "LO" }, { vr: "LO" }]]]);
  });
});

describe("the columns", () => {
  test("begin with the UIDs of the levels, and those of a later part follow", () => {
    const columns = createColumns();
    const names = (given: JsonObject) => columns.add([given]).map(({ name }) => name);
    expect(names({ PatientID: 1, SOPInstanceUID: 1, StudyInstanceUID: 1 })).toEqual([
      "StudyInstanceUID",
      "SOPInstanceUID",
      "PatientID",
    ]);
    expect(names({ PatientID: 2, Rows: 1, SeriesInstanceUID: 1 })).toEqual(["SeriesInstanceUID", "Rows"]);
    expect(columns.names()).toEqual(["StudyInstanceUID", "SOPInstanceUID", "PatientID", "SeriesInstanceUID", "Rows"]);
  });

  test("are a thousand at most", () => {
    const wide = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, at) => [`e${at}`, 1]));
    expect(createColumns().add([wide(1_000)])).toHaveLength(1_000);
    expect(() => createColumns().add([wide(1_001)])).toThrow("more than 1,000 different elements");
  });

  test("leave out of a row what it does not have", () => {
    expect(shown([{ PatientID: "1", PatientSex: null }, { PatientAge: "030Y" }]).cells).toEqual([
      ["1", null],
      [undefined, undefined, "030Y"],
    ]);
  });
});

test("a list with more items than a grid is built for is shown as its text", () => {
  const items = Array.from({ length: 200_000 }, (_, at) => ({ at }));
  const { cells, textPlaces } = shown([{ PatientID: "1", items }], BATCH_MAX_BYTES);
  expect(cells[0]?.[1]).toBe(JSON.stringify(items));
  expect(textPlaces).toEqual([1]);
});
