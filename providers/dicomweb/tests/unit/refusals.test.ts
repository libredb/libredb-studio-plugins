/** What a refusal says, and what it never repeats: a value of the search and what the connection signs in with. */
import { describe, expect, test } from "bun:test";
import { quotedText, refusalOf, tokenRefusalOf, warningIn } from "../../src/refusals";
import type { DicomwebRequest } from "../../src/routes";
import { secretForms } from "../../src/server-text";

const SEARCH: DicomwebRequest = { route: "studies", query: "" };
const SERIES: DicomwebRequest = { route: "studySeries", uids: { study: "1.2" } };
const METADATA: DicomwebRequest = { route: "studyMetadata", uids: { study: "1.2" } };
const withheld = (hides: readonly string[] = [], secrets: readonly string[] = []) => ({
  hides,
  secretForms: secretForms(secrets),
});

const BUSY = "The archive takes no more requests for now. Try again later.";
const LONG = "The archive takes no address this long. Name fewer filters or UIDs.";
test.each<[number, DicomwebRequest, string, string]>([
  [401, SEARCH, "authentication", "The archive refused the sign-in. Check Sign-in, User and Password."],
  [403, SEARCH, "permission", "This sign-in may not search studies."],
  [403, SERIES, "permission", "This sign-in may not search the series of this study."],
  [403, METADATA, "permission", "This sign-in may not read the metadata of this study."],
  [404, METADATA, "query", "No study with this UID, or this sign-in may not see it."],
  [404, { ...METADATA, route: "seriesMetadata" }, "query", "No series with this UID, or this sign-in may not see it."],
  [
    404,
    { ...METADATA, route: "instanceMetadata" },
    "query",
    "No instance with this UID, or this sign-in may not see it.",
  ],
  [404, SERIES, "query", "The archive has no such search, or nothing with the UID of this path."],
  [400, SEARCH, "query", "The archive refused the search: why."],
  [422, SEARCH, "query", "The archive refused the search: why."],
  [400, METADATA, "query", "The archive refused the request: why."],
  [413, SEARCH, "query", LONG],
  [414, SEARCH, "query", LONG],
  [429, SEARCH, "query", BUSY],
  [503, METADATA, "query", BUSY],
  [500, SEARCH, "database", "The archive answered 500: why."],
  [406, SEARCH, "database", "The archive answered 406: why."],
])("%d to %j is %s: %s", (status, request, kind, message) => {
  const refused = refusalOf(status, { errorMessage: "why" }, request, withheld());
  expect([refused.kind, refused.message, refused.answered]).toEqual([kind, message, { status }] as never);
});

describe("the reason of an archive", () => {
  const reason = (body: unknown) => refusalOf(400, body, SEARCH, withheld()).message;
  test("is one of four members, the one that says most first", () => {
    expect(reason({ Message: "b", Details: "a", HttpError: "c" })).toBe("The archive refused the search: a.");
    expect(reason({ message: "Is it so?", Details: " " })).toBe("The archive refused the search: Is it so?");
  });

  test("is none of a text that may be the address itself, or of any other answer", () => {
    for (const body of [undefined, "/studies?PatientID=MR-1", ["a"], { error: "x" }, { Message: 7 }, null]) {
      expect(reason(body)).toBe("The archive refused the search: it gave no reason.");
    }
  });

  test("is cut, after what it must not say was taken out", () => {
    const text = quotedText(`${"x".repeat(390)} Testa-Beispiel ${"y".repeat(99)}`, withheld(["Testa-Beispiel"]));
    expect(text).toBe(`${"x".repeat(390)} [value] y...`);
  });
});

describe("the warning of an archive", () => {
  test.each([
    ['299 archive.test "There is more"', "There is more"],
    ['299 archive.test:8042 "a \\"b\\" c", 199 x "y"', 'a "b" c'],
    ['199 archive.test "old"', undefined],
    ['299 archive.test ""', undefined],
    ["299 archive.test none", undefined],
    ["", undefined],
    [null, undefined],
  ])("%p says %p", (header, said) => {
    expect(warningIn(header)).toBe(said);
  });

  test("of any length is read in a moment", () => {
    const started = performance.now();
    warningIn(`299 a "${'\\"'.repeat(4_000)}`);
    warningIn(`299 ${"a".repeat(8_000)}`);
    expect(performance.now() - started).toBeLessThan(100);
  });
});

describe("a value of the search", () => {
  const said = (text: string, ...values: string[]) => quotedText(text, withheld(values));

  test.each([
    ["No patient named Testa.", "Testa", "No patient named [value]."],
    ["No patient named TESTA.", "Testa", "No patient named [value]."],
    ["bad name Anna%20Testa", "Anna Testa", "bad name [value]"],
    ["bad name Anna+Testa", "Anna Testa", "bad name [value]"],
    ["Anna is not known", "Anna Testa", "[value] is not known"],
    ["nobody is called Anna or Testa", "Testa^Anna*", "nobody is called [value] or [value]"],
    ["no name 山田^太郎", "Yamada^Tarou=山田^太郎", "no name [value]^[value]"],
    ["no study from 20260101 to 20260131", "20260101-20260131", "no study from [value] to [value]"],
    ["no study from 2026-01-01 to 2026.01.31", "20260101-20260131", "no study from [value] to [value]"],
    ["bad day 1961/03/12 or 1961-03-12T00:00", "19610312", "bad day [value] or [value]T00:00"],
    ["no patient MULLER^JORG", "Müller^Jörg", "no patient [value]"],
    ["no patient Mu\u0308ller", "Müller", "no patient [value]"],
    ["inexistent study 1.2.840.1", "1.2.840.1", "inexistent study [value]"],
    ["inexistent study 1.2.840.1", "1.2.9,1.2.840.1", "inexistent study [value]"],
    ["neither Bert nor Carl", "Bert,Carl", "neither [value] nor [value]"],
    ['bad "a\\"b c"', 'a"b c', 'bad "[value]"'],
    ["a (b) [c] is no pattern", "(b) [c]", "a [value] is no pattern"],
    ["the number 42 stays", "42", "the number 42 stays"],
    ['bad value "Li", or LI', "Li", 'bad value "[value]", or [value]'],
    ["Livia did not live in Ali", "Li", "Livia did not live in Ali"],
    ["bad value:李伟", "李伟", "bad value:[value]"],
    ["a-b/c is no range", "a-b/c", "[value] is no range"],
  ])("%j with %j is %j", (text, value, shown) => {
    expect(said(text, value)).toBe(shown);
  });

  test("is taken out of many, and the text is left out where it repeats too many of them", () => {
    const numbers = Array.from({ length: 5_000 }, (_, at) => String(19_610_000_000 + at));
    const list = numbers.join(",");
    expect(said("bad number 19610004999, not today", list)).toBe("bad number [value], not today");
    expect(said(`bad numbers ${numbers.join(" ")}`, list)).toBe(
      "(the archive's text was left out, since it repeats too many values of this search)",
    );
  });

  test("is taken out where it is long, also where the archive cut it off", () => {
    const list = Array.from({ length: 50 }, (_, at) => String(19_610_000_000 + at)).join(",");
    const address = `made-up/${"a".repeat(60)}/4711-0`;
    for (const value of [list, address, "x".repeat(60_000)]) {
      for (const length of [70, 77, value.length]) {
        expect(said(`bad value ${value.slice(0, length)} here`, value)).toBe("bad value [value] here");
        const written = encodeURIComponent(value).slice(0, length);
        expect(said(`bad value ${written} here`, value)).toBe("bad value [value] here");
      }
    }
  });

  test("is taken out where it is long and holds blanks, with the short numbers and the cut word behind them", () => {
    const address = "a house at the lower end of the long street behind the old church on floor 17 B 42 Testahausen";
    for (const length of [70, 78, 83, 90, address.length]) {
      expect(said(`bad value "${address.slice(0, length)}" here`, address)).toMatch(/^bad value "\[value\]"? here$/);
    }
    expect(said(`bad value ${address.toUpperCase()} here`, address)).toBe("bad value [value] here");
    const other = `${"a".repeat(70)} 17`;
    expect(said(`bad value ${other} here`, other)).toBe("bad value [value] here");
  });

  test("is taken out where its 64th place is the middle of a character", () => {
    const value = `${"x".repeat(63)}\u{20BB7}${"y".repeat(10)}`;
    expect(said(`bad value ${value} here`, value)).toBe("bad value [value] here");
    expect(said(`bad value ${value.slice(0, 70)} here`, value)).toBe("bad value [value] here");
  });

  test("is taken out with the marks the archive cut it off with", () => {
    expect(said(`bad value ${"x".repeat(70)}(more) here`, "x".repeat(90))).toBe("bad value [value] here");
  });

  test("takes nothing else out with it where the text holds the whole of it", () => {
    const value = "x".repeat(90);
    expect(said(`{"value":"${value}","reason":"made-up"}`, value)).toBe('{"value":"[value]","reason":"made-up"}');
  });

  test("is taken out whole where it is a part of another", () => {
    expect(said("Testa-Beispiel and Testa", "Testa", "Testa-Beispiel")).toBe("[value] and [value]");
  });
});

test("the credential stands in no quoted text, in any form of it", () => {
  const secret = "made/up+made/up";
  for (const form of [secret, encodeURIComponent(secret), Buffer.from(`ann:${secret}`).toString("base64")]) {
    const text = quotedText(`wrong: ${form}`, withheld([], [secret]));
    expect(text).toBe("(the server's text was withheld because it contained the configured credential)");
  }
});

test.each([
  [
    400,
    { error: "invalid_client" },
    "authentication",
    "The token address refused the client: invalid_client. Check User and Password.",
  ],
  [
    401,
    { error: "secret words", error_description: "x" },
    "authentication",
    "The token address refused the client: no reason was stated. Check Token address, User and Password.",
  ],
  [
    400,
    { error: "invalid_scope" },
    "authentication",
    "The token address refused the client: invalid_scope. Check Scopes.",
  ],
  [404, undefined, "connection", "The token address answered 404, and no token. Check Token address."],
  [
    500,
    { error: "invalid_client" },
    "connection",
    "The token address answered 500, and no token. Check Token address.",
  ],
])("%d with %j from the token address is %s: %s", (status, body, kind, message) => {
  expect(tokenRefusalOf(status, body)).toMatchObject({ kind, message });
});
