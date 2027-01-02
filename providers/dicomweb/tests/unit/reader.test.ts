/**
 * The result of a search from its start to its end, over archives that answer less than they were asked for, pass over
 * what they were asked, or change meanwhile, and metadata, which is one answer.
 */
import { describe, expect, test } from "bun:test";
import type { JsonObject } from "../../src/answer";
import { DicomwebError } from "../../src/errors";
import { type Reader, readerOf } from "../../src/reader";
import { readRequest } from "../../src/request";
import { numberOf } from "../../src/elements";
import { rowOf, studies, study } from "../helpers/elements";
import {
  archiveOf,
  refusedWith,
  type Scripted,
  countingFirst,
  scripted,
  tooLarge,
  withoutOffset,
} from "../helpers/scripted";

const reader = (archive: Scripted, text = "/studies"): Reader =>
  readerOf(archive.send, readRequest(text, "http://archive.test:80"), { quotes: (said) => `quoted ${said}` });

interface Told {
  /** The numbers of the patients, in the order they came. */
  readonly ids: readonly string[];
  readonly said: readonly string[];
  readonly whole: boolean;
}

/** Everything a reader reads, asked for `count` rows at a time. */
async function drain(from: Reader, count = Number.POSITIVE_INFINITY): Promise<Told> {
  const ids: string[] = [];
  const said: string[] = [];
  while (!from.ended) {
    // oxlint-disable-next-line no-await-in-loop -- each part starts where the one before it ended.
    const { rows } = await from.next(count);
    ids.push(...rows.map(({ PatientID }) => String(PatientID)));
    said.push(...from.said());
  }
  return { ids, said, whole: from.whole };
}

const upTo = (count: number) => Array.from({ length: count }, (_, at) => `P-${at + 1}`);

async function refusal(work: Promise<unknown>): Promise<readonly [string, string]> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof DicomwebError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return [error.kind, error.message];
}

const SEVERAL =
  "These rows were read in more than one answer. What came or went on the archive meanwhile may be missing among these studies.";
const MOVED = "The archive's list changed while it was read, so some studies may be missing. Run the search again.";

describe("the end of a search", () => {
  test("is an answer that brings no new row, and each request begins at the last row read", async () => {
    const archive = archiveOf(studies(450));
    expect(await drain(reader(archive))).toEqual({ ids: upTo(450), said: [SEVERAL], whole: true });
    expect(archive.queries()).toEqual([
      "limit=200",
      "limit=200&offset=199",
      "limit=200&offset=398",
      "limit=200&offset=449",
    ]);
  });

  test("is not a short answer, since an archive may have a smaller cap of its own", async () => {
    const archive = archiveOf(studies(30), 10);
    expect(await drain(reader(archive))).toEqual({ ids: upTo(30), said: [SEVERAL], whole: true });
    expect(archive.queries().slice(0, 3)).toEqual(["limit=200", "limit=200&offset=9", "limit=200&offset=18"]);
  });

  test("of few rows is seen by one more small request, and no second answer is told of", async () => {
    const archive = archiveOf(studies(3));
    expect(await drain(reader(archive))).toEqual({ ids: upTo(3), said: [], whole: true });
    expect(archive.queries()).toEqual(["limit=200", "limit=200&offset=2"]);
  });

  test("comes after the second answer of an archive that passes over offset, and says so", async () => {
    const rows = studies(10);
    const archive = scripted(...Array.from({ length: 5 }, () => rows));
    expect(await drain(reader(archive))).toEqual({
      ids: upTo(10),
      said: [
        "The archive answered its first studies again in the place of further ones, so there may be more than these. Narrow the search.",
      ],
      whole: false,
    });
    expect(archive.asked).toHaveLength(2);
  });

  test("of an archive that passes over limit is its one answer", async () => {
    const rows = studies(1_000);
    const all = ({ query = "" }) => rows.slice(Number(new URLSearchParams(query).get("offset") ?? 0));
    const archive = scripted(all, all);
    expect((await drain(reader(archive))).ids).toEqual(upTo(1_000));
    expect(archive.asked).toHaveLength(2);
  });

  test("without a row says who may see none", async () => {
    for (const [text, sentence] of [
      ["/studies", "No study matches, or this sign-in may not see those that do."],
      ["/series", "No series matches, or this sign-in may not see those that do."],
      ["/instances", "No instance matches, or this sign-in may not see those that do."],
      ["/studies?offset=900", "The archive gave no studies from offset 900 on. Fewer may match."],
      [
        "/studies?PatientName=A+B",
        "No study matches, or this sign-in may not see those that do. + is read as a plus sign; write %20 for a blank.",
      ],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one search after another, so a failure names its own.
      expect(await drain(reader(archiveOf([]), text))).toEqual({ ids: [], said: [sentence], whole: true });
    }
  });
});

describe("a search with a filter whose answer is short", () => {
  const TEXT = "/studies?PatientID=P-*";

  test("is asked for once more without a limit, which an archive may count before it looks at the filter", async () => {
    const rows = studies(900);
    const fit = [3, 190, 420, 800].map((at) => rows[at] as JsonObject);
    const archive = countingFirst(rows, new Set(fit));
    expect(await drain(reader(archive, TEXT))).toEqual({
      ids: ["P-4", "P-191", "P-421", "P-801"],
      said: [SEVERAL],
      whole: true,
    });
    expect(archive.queries()).toEqual(["PatientID=P-*&limit=200", "PatientID=P-*&offset=1", "PatientID=P-*&offset=4"]);
  });

  test("is so too where it has no row, and where a full one came before it", async () => {
    const rows = studies(900);
    const late = countingFirst(rows, new Set(rows.slice(500, 503)));
    expect((await drain(reader(late, TEXT))).ids).toEqual(["P-501", "P-502", "P-503"]);
    expect(late.queries().slice(0, 2)).toEqual(["PatientID=P-*&limit=200", "PatientID=P-*"]);
    const early = countingFirst(rows, new Set([...rows.slice(0, 250), ...rows.slice(700)]));
    expect((await drain(reader(early, TEXT))).ids).toEqual([...upTo(250), ...upTo(900).slice(700)]);
  });

  test("ends with an answer of nothing new, and a smaller cap of the archive cuts nothing", async () => {
    const archive = archiveOf(studies(30), 10);
    expect(await drain(reader(archive, TEXT))).toEqual({ ids: upTo(30), said: [SEVERAL], whole: true });
    expect(archive.queries().slice(0, 3)).toEqual([
      "PatientID=P-*&limit=200",
      "PatientID=P-*&offset=9",
      "PatientID=P-*&offset=18",
    ]);
    const none = archiveOf([]);
    expect(await drain(reader(none, TEXT))).toMatchObject({ ids: [], whole: true });
    expect(none.queries()).toEqual(["PatientID=P-*&limit=200", "PatientID=P-*"]);
  });

  test("is refused where the whole is too large, since a part of it may leave rows out", async () => {
    const from = reader(scripted(studies(3), tooLarge()), TEXT);
    await from.next(5);
    expect(await refusal(from.next(5))).toEqual([
      "byte-budget-refusal",
      "What is left of this search is larger than one answer may be, 32 MiB or 1,000,000 values. Narrow the search.",
    ]);
  });

  test("says that an archive began again at its first row", async () => {
    const rows = studies(10);
    const told = await drain(reader(scripted(rows, rows), TEXT));
    expect([told.ids, told.whole]).toEqual([upTo(10), false]);
    expect(told.said).toEqual([expect.stringContaining("answered its first studies again")]);
  });
});

describe("an archive that refuses to go on behind the rows it gave", () => {
  const unsure = (rows: string) =>
    `The archive reads this search only from its start, so it cannot be told whether more than these ${rows} match. Narrow the search.`;

  test("is asked from the start again, and every row comes once", async () => {
    const archive = withoutOffset(studies(450));
    expect(await drain(reader(archive))).toEqual({
      ids: upTo(450),
      said: [SEVERAL, unsure("450 studies")],
      whole: false,
    });
    expect(archive.queries()).toEqual(["limit=200", "limit=200&offset=199", "limit=399", "limit=598", "limit=649"]);
  });

  test("is told of where a cap of its own may have cut the rows", async () => {
    const told = await drain(reader(withoutOffset(studies(30), 10)));
    expect(told).toEqual({ ids: upTo(10), said: [unsure("10 studies")], whole: false });
  });

  test("gives as many as a limit says, and no more is said then", async () => {
    const told = await drain(reader(withoutOffset(studies(450)), "/studies?limit=300"));
    expect([told.ids, told.whole]).toEqual([upTo(300), true]);
    expect(told.said).toEqual([SEVERAL, "The first 300 studies, as limit says. More follow: raise it or take it out."]);
  });

  test("says that its list moved, where the last row is at another place", async () => {
    const rows = studies(20);
    const archive = scripted(rows.slice(0, 10), refusedWith(400), rows.slice(1), rows.slice(1));
    expect((await drain(reader(archive), 9)).said).toContain(MOVED);
  });

  test("is refused as it says where the text has the offset, or where the whole is too large", async () => {
    expect(await refusal(reader(withoutOffset(studies(9)), "/studies?offset=3").next(5))).toEqual([
      "query",
      "refused with 400",
    ]);
    const from = reader(scripted(studies(3), refusedWith(400), tooLarge()));
    await from.next(2);
    expect(await refusal(from.next(2))).toEqual([
      "byte-budget-refusal",
      "What is left of this search is larger than one answer may be, 32 MiB or 1,000,000 values. Narrow the search.",
    ]);
  });
});

test("a study of the same UID of another patient is a row of its own", async () => {
  const rows = [study(1), study(2), study(1, { PatientID: "P-9" }), study(3)];
  expect(await drain(reader(archiveOf(rows, 2)))).toMatchObject({ ids: ["P-1", "P-2", "P-9", "P-3"] });
});

test("an archive that goes on in neither way is told of with what it gave", async () => {
  const from = reader(scripted(studies(200), refusedWith(400), refusedWith(400)));
  await from.next(150);
  expect(await refusal(from.next(150))).toEqual([
    "query",
    "The archive goes on behind the first 200 studies in no way this package knows. Narrow the search.",
  ]);
});

describe("what is asked for", () => {
  test("is one row more than is wanted, and the last one once more", async () => {
    const archive = archiveOf(studies(100));
    const from = reader(archive, "/studies?PatientID=P-*&offset=5");
    await from.next(20);
    await from.next(20);
    expect(archive.queries()).toEqual(["PatientID=P-*&limit=21&offset=5", "PatientID=P-*&limit=22&offset=25"]);
  });

  test("with a limit is no more than it, and one row that is not shown tells that more follow", async () => {
    const archive = archiveOf(studies(30));
    expect(await drain(reader(archive, "/studies?limit=7"))).toEqual({
      ids: upTo(7),
      said: ["The first 7 studies, as limit says. More follow: raise it or take it out."],
      whole: true,
    });
    expect(archive.queries()).toEqual(["limit=8"]);
    expect((await drain(reader(archiveOf(studies(30)), "/studies?limit=1"))).said).toEqual([
      "The first 1 study, as limit says. More follow: raise it or take it out.",
    ]);
  });

  test("with a limit that is the number of the rows says nothing of more", async () => {
    expect(await drain(reader(archiveOf(studies(7)), "/studies?limit=7"))).toEqual({
      ids: upTo(7),
      said: [],
      whole: true,
    });
    const capped = await drain(reader(archiveOf(studies(30), 5), "/studies?limit=12"));
    expect([capped.ids, capped.said.at(-1)]).toEqual([upTo(12), expect.stringContaining("The first 12 studies")]);
  });

  test("is asked for with an eighth of the rows where the answer is too large, and stays at it", async () => {
    const archive = scripted(tooLarge(), studies(25), studies(26).slice(24), tooLarge(), tooLarge(), tooLarge());
    const from = reader(archive);
    expect((await from.next(1_000)).rows).toHaveLength(25);
    expect((await from.next(1_000)).rows).toHaveLength(1);
    expect(await refusal(from.next(1_000))).toEqual([
      "byte-budget-refusal",
      "Even the fewest rows this search can be asked for are larger than one answer may be, 32 MiB or 1,000,000 values. Name fewer elements in includefield, or narrow the search.",
    ]);
    expect(archive.queries()).toEqual([
      "limit=200",
      "limit=25",
      "limit=25&offset=24",
      "limit=25&offset=25",
      "limit=3&offset=25",
      "limit=2&offset=25",
    ]);
  });
});

describe("a list that changes meanwhile", () => {
  test.each([
    [[3], []],
    [[3, 4], ["P-11"]],
  ])("says so where the rows at %j went, and %j was not read", async (gone, missed) => {
    const before = studies(25);
    const after = before.filter((_, at) => !gone.includes(at));
    const archive = scripted(before.slice(0, 10), after.slice(9, 19), after.slice(18), after.slice(after.length - 1));
    const told = await drain(reader(archive), 9);
    expect(upTo(25).filter((id) => !told.ids.includes(id))).toEqual(missed);
    expect(told.said).toEqual([SEVERAL, MOVED]);
    expect(told.whole).toBe(false);
  });

  test("shows no row twice where one came in front", async () => {
    const before = studies(15);
    const after = [study(99), ...before];
    const archive = scripted(before.slice(0, 10), after.slice(9), after.slice(15));
    const { ids, said } = await drain(reader(archive), 9);
    expect(ids).toEqual(upTo(15));
    expect(said).toEqual([SEVERAL, MOVED]);
  });

  test("says so where the rest of it is gone, and ends", async () => {
    const { ids, said, whole } = await drain(reader(scripted(studies(5), [])));
    expect([ids, said, whole]).toEqual([upTo(5), [MOVED], false]);
  });
});

describe("a row", () => {
  test("without its UID fails the answer", async () => {
    for (const [text, row, word] of [
      ["/studies", { PatientID: "x" }, "StudyInstanceUID"],
      ["/series", { StudyInstanceUID: "1.2" }, "SeriesInstanceUID"],
      ["/instances", { StudyInstanceUID: "1.2", SeriesInstanceUID: "1.3" }, "SOPInstanceUID"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await refusal(reader(scripted([rowOf(row)]), text).next(5))).toEqual([
        "database",
        `The archive's answer has a row without ${word}. Nothing of it is shown.`,
      ]);
    }
  });

  test("with the UID of another patient's study is a row of its own", async () => {
    const twins = [study(1), study(1, { PatientID: "P-2" })];
    expect((await drain(reader(archiveOf(twins)))).ids).toEqual(["P-1", "P-2"]);
  });

  test("of another study than the path names fails the answer, and one that leaves it out does not", async () => {
    const series = (more: object) => rowOf({ SeriesInstanceUID: "1.3", ...more });
    const text = "/studies/1.2/series";
    expect(await refusal(reader(scripted([series({ StudyInstanceUID: "1.9" })]), text).next(5))).toEqual([
      "database",
      "The archive answered with another study than the one the path names. Nothing of it is shown.",
    ]);
    const silent = await drain(reader(archiveOf([series({})]), text));
    expect([silent.ids.length, silent.said]).toEqual([1, []]);
  });
});

describe("a filter", () => {
  test("that was passed over refuses the answer, with its name and how many rows, and no value", async () => {
    const rows = [
      study(1, { StudyDate: "20260101" }),
      study(2, { StudyDate: "20250101" }),
      study(3, { StudyDate: "20250102" }),
    ];
    const refused = await refusal(reader(scripted(rows), "/studies?StudyDate=20260101").next(50));
    expect(refused).toEqual([
      "database",
      "The archive passed over StudyDate: 2 of the 3 studies it answered have another one than was asked for. Nothing of them is shown.",
    ]);
    const [, one] = await refusal(reader(scripted(rows.slice(0, 2)), "/studies?00080020=20260101").next(50));
    expect(one).toContain("StudyDate: 1 of the 2 studies it answered has another one");
  });

  test("that was passed over in a later answer refuses that one", async () => {
    const rows = studies(10, { Modality: "CT" });
    const archive = scripted(rows, [rows[9] as JsonObject, study(11, { PatientSex: "M" })]);
    const from = reader(archive, "/studies?PatientSex=F");
    await from.next(9);
    expect((await refusal(from.next(9)))[1]).toContain("The archive passed over PatientSex: 1 of the 2");
  });

  test("of a patient's number asks for the other ones where a row states another, and shows the rows that hold it", async () => {
    const [plain] = studies(1, { PatientID: "MAIN" });
    const full = Object.assign({}, plain, rowOf({ OtherPatientIDsSequence: [rowOf({ PatientID: "OTHER" })] }));
    const archive = scripted([plain as JsonObject], [full], [full]);
    expect(await drain(reader(archive, "/studies?PatientID=OTHER"))).toEqual({ ids: ["MAIN"], said: [], whole: true });
    expect(archive.queries()).toEqual([
      "PatientID=OTHER&limit=200",
      "PatientID=OTHER&includefield=00101002&limit=200",
      "PatientID=OTHER&includefield=00101002",
    ]);
  });

  test("of a patient's number is passed over where no other one is the one that was asked for", async () => {
    const rows = studies(1, { PatientID: "MAIN" });
    const archive = scripted(rows, rows);
    expect((await refusal(reader(archive, "/studies?PatientID=OTHER").next(5)))[1]).toStartWith(
      "The archive passed over PatientID: 1 of the 1 studies",
    );
    expect(archive.asked).toHaveLength(2);
  });

  test("of an element the rows leave out or have empty is told once for each page that adds some", async () => {
    const [full, without, empty] = [study(1, { StudyDate: "20260101" }), study(2), study(3, { StudyDate: undefined })];
    const archive = scripted([full, without], [without, empty], [empty]);
    const from = reader(archive, "/studies?StudyDate=20260101");
    const said = (rows: number, verb: string, what: string) =>
      `${rows} ${what} of this result ${verb} not state StudyDate, which was asked for. Only the archive's word says that they fit.`;
    await from.next(1);
    expect(from.said()).toEqual([said(1, "does", "study")]);
    await from.next(1);
    expect(from.said()).toEqual([said(2, "do", "studies"), SEVERAL]);
    await from.next(1);
    expect([from.said(), from.ended]).toEqual([[], true]);
  });

  test("of the kinds of device in a study is counted by the archive, so another one refuses nothing", async () => {
    const rows = [study(1, { ModalitiesInStudy: ["CT"] }), study(2, { ModalitiesInStudy: ["KO"] })];
    const told = await drain(reader(archiveOf(rows), "/studies?ModalitiesInStudy=CT"));
    expect([told.ids, told.said]).toEqual([
      ["P-1", "P-2"],
      [
        "1 study of this result does not name in ModalitiesInStudy the kind of device that was asked for. The archive counts it from series it may not show.",
      ],
    ]);
  });

  test("of a name is not checked where names that sound alike are asked for, and the others are", async () => {
    const rows = [study(1, { PatientName: "Meier", PatientSex: "F" })];
    const FUZZY =
      "Names that only sound alike may be among these rows, and an archive without fuzzymatching answers as if it were not asked for. The names were not checked.";
    const asked = (sex: string) => `/studies?PatientName=Mayer&PatientSex=${sex}&fuzzymatching=true`;
    expect(await drain(reader(archiveOf(rows), asked("F")))).toMatchObject({ ids: ["P-1"], said: [FUZZY] });
    expect((await refusal(reader(scripted(rows), asked("M")).next(5)))[1]).toContain("passed over PatientSex");
    expect((await refusal(reader(scripted(rows), "/studies?PatientName=Mayer").next(5)))[1]).toContain(
      "passed over PatientName",
    );
  });
});

test("elements of includefield without a value in the first answer are named once", async () => {
  const text = "/studies?includefield=all,PatientAge,00091001,PatientSex,PixelData";
  const pixels = { [numberOf("PixelData") ?? ""]: { vr: "OW", BulkDataURI: "http://elsewhere.test/1" } };
  const rows = studies(300, { PatientSex: "F", PatientAge: undefined }).map((row) => Object.assign({}, row, pixels));
  expect((await drain(reader(archiveOf(rows), text))).said).toEqual([
    "The archive gave no value for PatientAge, 00091001. Its metadata may have one: GET /studies/<UID>/metadata.",
    SEVERAL,
  ]);
  const twelve = Array.from({ length: 12 }, (_, at) => `000910${10 + at}`).join(",");
  expect((await drain(reader(archiveOf(studies(1)), `/studies?includefield=${twelve}`))).said[0]).toContain(
    "00091019 and 2 more.",
  );
});

test("a warning of the archive is told, but for one that says what the reader goes on behind anyway", async () => {
  const warned = (said: string) => scripted({ rows: studies(1), said }, studies(1));
  expect((await drain(reader(warned("Filter ignored")))).said).toEqual(["The archive says: quoted Filter ignored"]);
  expect((await drain(reader(warned("There are additional results that can be requested")))).said).toEqual([]);
});

describe("a reader goes on from where it is", () => {
  test("after a request that failed, with the same one", async () => {
    const rows = studies(30);
    const archive = scripted(rows.slice(0, 11), refusedWith(500), rows.slice(10, 20), rows.slice(19), rows.slice(29));
    const from = reader(archive);
    await from.next(10);
    const before = [from.said(), from.ended, from.whole, from.weight];
    await expect(from.next(10)).rejects.toThrow("refused with 500");
    expect([from.said(), from.ended, from.whole, from.weight]).toEqual(before);
    expect((await drain(from, 10)).ids).toEqual(upTo(30).slice(11));
    expect(archive.queries()[1]).toBe(archive.queries()[2] as string);
  });

  test("twice, whatever the first one reads meanwhile", async () => {
    const archive = archiveOf(studies(40));
    const first = reader(archive);
    await first.next(9);
    const [left, right] = [first.onward(archive.send), first.onward(archive.send)];
    const leftIds = (await drain(left, 10)).ids;
    expect(leftIds).toEqual(upTo(40).slice(10));
    expect((await drain(right, 10)).ids).toEqual(leftIds);
    expect([first.ended, left.ended]).toEqual([false, true]);
  });

  test("and ends where an archive begins again behind more rows than are remembered", async () => {
    const rows = studies(50_100);
    const archive = scripted(...Array.from({ length: 4 }, () => rows));
    const { ids, said, whole } = await drain(reader(archive, "/studies?PatientID=P-*"));
    expect([ids.length, whole, archive.asked.length]).toEqual([50_100, false, 2]);
    expect(said).toEqual([expect.stringContaining("answered its first studies again")]);
  });

  test("with fifty thousand rows remembered at most", async () => {
    // Each answer is as large as an archive that passes over limit may make it.
    const archive = scripted(studies(60_000), []);
    const from = reader(archive);
    expect((await from.next(10)).rows).toHaveLength(60_000);
    expect(from.weight).toBe(50_000 * 128);
  });
});

describe("metadata", () => {
  const TEXT = "/studies/2.25.9.1/metadata";
  test("is one answer with a row for each instance", async () => {
    const archive = scripted([study(1), study(1)]);
    const from = reader(archive, TEXT);
    expect((await from.next(1)).rows).toHaveLength(2);
    expect([from.ended, from.whole, from.said(), from.weight]).toEqual([true, true, [], 0]);
    expect(archive.asked).toEqual([{ route: "studyMetadata", uids: { study: "2.25.9.1" }, hides: ["2.25.9.1"] }]);
  });

  test("of nothing says so", async () => {
    expect((await drain(reader(scripted([]), TEXT))).said).toEqual(["The archive gave no metadata here."]);
  });

  test("of another study is not shown", async () => {
    expect((await refusal(reader(scripted([study(2)]), TEXT).next(1)))[1]).toStartWith(
      "The archive answered with another study",
    );
  });

  test("that is too large says how to read a part of it, and is asked for once", async () => {
    const archive = scripted(tooLarge());
    expect(await refusal(reader(archive, TEXT).next(1))).toEqual([
      "byte-budget-refusal",
      "The metadata here is larger than one answer may hold, 32 MiB or 1,000,000 values. Search the instances with the elements you need: GET /studies/<UID>/instances?includefield=Rows,Columns",
    ]);
    expect(archive.asked).toHaveLength(1);
  });
});
