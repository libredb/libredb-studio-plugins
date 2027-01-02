/** What a refusal says, and what it never repeats: a value of the search and what the connection signs in with. */
import { describe, expect, test } from "bun:test";
import { outcomeText, quotedText, refusalOf, tokenRefusalOf } from "../../src/refusals";
import type { FhirRequest } from "../../src/routes";
import { secretForms } from "../../src/server-text";

const SEARCH: FhirRequest = { route: "search", kind: "Patient", form: "" };
const RECORD: FhirRequest = { route: "record", kind: "Patient", id: "p1" };
const withheld = (hides: readonly string[] = [], secrets: readonly string[] = []) => ({
  hides,
  secretForms: secretForms(secrets),
});
const outcome = (...diagnostics: readonly string[]) => ({
  resourceType: "OperationOutcome",
  issue: diagnostics.map((each) => ({ severity: "error", code: "processing", diagnostics: each })),
});
const refused = (status: number, request: FhirRequest, body: unknown = outcome("why")) => {
  const { kind, message } = refusalOf(status, body, request, withheld());
  return [kind, message];
};

test.each<[number, FhirRequest, string, string]>([
  [401, SEARCH, "authentication", "The server refused the sign-in. Check Sign-in, User and Password."],
  [403, SEARCH, "permission", "This sign-in may not search this kind of record."],
  [403, RECORD, "permission", "This sign-in may not read this record."],
  [403, { ...RECORD, route: "history" }, "permission", "This sign-in may not read the history of this record."],
  [404, RECORD, "query", "No record Patient/p1, or this sign-in may not see it."],
  [410, RECORD, "query", "This record was deleted. GET Patient/p1/_history shows its versions."],
  [
    404,
    { ...RECORD, route: "version", version: "9" },
    "query",
    "No such version of Patient/p1, or this sign-in may not see it.",
  ],
  [
    410,
    { ...RECORD, route: "version", version: "9" },
    "query",
    "This version was deleted. GET Patient/p1/_history shows its versions.",
  ],
  [
    404,
    { route: "page", rest: "/x" },
    "query",
    "The server no longer holds the place where this result stopped. Run the search again.",
  ],
  [
    410,
    { route: "page", rest: "/x" },
    "query",
    "The server no longer holds the place where this result stopped. Run the search again.",
  ],
  [400, SEARCH, "query", "The server refused the search: why."],
  [404, SEARCH, "query", "The server refused the search: why."],
  [422, SEARCH, "query", "The server refused the search: why."],
  [429, SEARCH, "query", "The server takes no more requests for now. Try again later."],
  [500, SEARCH, "database", "The server answered 500: why."],
  [500, { route: "page", rest: "/x" }, "database", "The server answered 500: why."],
  [
    404,
    { route: "description" },
    "connection",
    "No FHIR server answers at this address. Check Host, Port and Base path.",
  ],
  [
    400,
    { route: "description" },
    "connection",
    "No FHIR server answers at this address. Check Host, Port and Base path.",
  ],
  [
    401,
    { route: "description" },
    "authentication",
    "The server refused the sign-in. Check Sign-in, User and Password.",
  ],
  [503, { route: "description" }, "database", "The server answered 503: why."],
])("%d to %j is %s: %s", (status, request, kind, message) => {
  expect(refused(status, request)).toEqual([kind, message]);
});

describe("the text of an OperationOutcome", () => {
  test("is the first three reasons, each in the best words there are", () => {
    expect(outcomeText(outcome("a", "b", "c", "d"))).toBe("a b c");
    const issue = [{ code: "invalid", details: { text: "the text" } }, { code: "not-found" }, { severity: "error" }];
    expect(outcomeText({ resourceType: "OperationOutcome", issue })).toBe("the text not-found");
    expect(outcomeText({ resourceType: "OperationOutcome" })).toBe("it gave no reason");
  });

  test("is none of another answer", () => {
    for (const body of [undefined, "<html>", { resourceType: "Patient" }, { issue: [{ diagnostics: "x" }] }]) {
      expect(outcomeText(body)).toBeUndefined();
    }
    expect(refusalOf(400, "<html>", SEARCH, withheld())).toMatchObject({
      message: "The server refused the search: it gave no reason.",
      refused: { status: 400, said: undefined },
    });
  });

  test("is cut, after what it must not say was taken out", () => {
    const text = quotedText(`${"x".repeat(390)} Testa-Beispiel ${"y".repeat(99)}`, withheld(["Testa-Beispiel"]));
    expect(text).toBe(`${"x".repeat(390)} [value] y...`);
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
    ["bad id 4711-0", "http://example.test/mrn|4711-0", "bad id [value]"],
    ["bad id http%3A%2F%2Fexample.test%2Fmrn%7C4711-0", "http://example.test/mrn|4711-0", "bad id [value]"],
    ["bad date 1961-05-17", "ge1961-05-17", "bad date [value]"],
    ["Patient/abc-77 is not known", "Patient/abc-77", "[value] is not known"],
    ["abc-77 is not known", "Patient/abc-77", "[value] is not known"],
    ["neither Bert nor Carl", "Bert,Carl", "neither [value] nor [value]"],
    ['bad "a\\"b c"', 'a"b c', 'bad "[value]"'],
    ["bad a,b!", "a\\,b", "bad [value]!"],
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
      "(the server's text was left out, since it repeats too many values of this search)",
    );
  });

  test("is taken out where it is long, also where the server cut it off", () => {
    const list = Array.from({ length: 50 }, (_, at) => String(19_610_000_000 + at)).join(",");
    const address = `http://example.test/${"a".repeat(60)}|4711-0`;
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

  test("is taken out with the marks the server cut it off with", () => {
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
    "The token address refused the client: no reason was stated. Check User and Password.",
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
