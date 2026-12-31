import { describe, expect, test } from "bun:test";
import { type GoogleRequest, type HttpRequest, requestOf, SCOPE, TOKEN_URL } from "../../src/operations";
import { SPREADSHEET_ID } from "../helpers/credentials";
import { readMask } from "../helpers/fake-google-sheets";

const spreadsheetId = SPREADSHEET_ID;
const BLOCKS = (["values", "formulas", "text"] as const).flatMap((show) =>
  [true, false].map((merges) => ({ operation: "block", spreadsheetId, ranges: ["'A'!A1:B2"], show, merges }) as const),
);
const READS: readonly GoogleRequest[] = [
  { operation: "alive", spreadsheetId },
  { operation: "about", spreadsheetId },
  { operation: "heads", spreadsheetId, ranges: ["'A'!A1:B2", "'B'!A1:B2"] },
  ...BLOCKS,
];
const fieldsOf = ({ query }: HttpRequest) => query.find(([name]) => name === "fields")?.[1] ?? "";

describe("the table of requests", () => {
  test("signs in with one POST of a form to one address", () => {
    const { timeoutMs, maxBytes, ...request } = requestOf({ operation: "token", assertion: "a.b.c" });
    expect(request).toEqual({
      method: "POST",
      host: "oauth2.googleapis.com",
      path: "/token",
      query: [],
      form: { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: "a.b.c" },
    });
    expect([timeoutMs, maxBytes]).toEqual([30_000, 65_536]);
    expect(TOKEN_URL).toBe("https://oauth2.googleapis.com/token");
    expect(SCOPE).toBe("https://www.googleapis.com/auth/spreadsheets.readonly");
  });

  test("everything else is a GET of the one spreadsheet, with a mask of declared members", () => {
    for (const read of READS) {
      const request = requestOf(read);
      expect(request.method).toBe("GET");
      expect(request.host).toBe("sheets.googleapis.com");
      expect(request.path).toBe(`/v4/spreadsheets/${SPREADSHEET_ID}`);
      expect(request.form).toBeUndefined();
      expect(request.query).toContainEqual(["prettyPrint", "false"]);
      expect(() => readMask(fieldsOf(request))).not.toThrow();
    }
  });

  test("asks for the text of a formula, a shown text and merged areas only where they are wanted, and never for a title", () => {
    const asked = (word: string) =>
      BLOCKS.filter((block) => fieldsOf(requestOf(block)).includes(word)).map(({ show, merges }) => [show, merges]);
    expect(asked("formulaValue")).toEqual([
      ["formulas", true],
      ["formulas", false],
    ]);
    expect(asked("formattedValue")).toEqual([
      ["text", true],
      ["text", false],
    ]);
    expect(asked("merges")).toEqual([
      ["values", true],
      ["formulas", true],
      ["text", true],
    ]);
    expect(READS.map((read) => fieldsOf(requestOf(read))).join()).not.toMatch(
      /message|properties\([^)]*locale[^)]*title/,
    );
  });

  test("a range is one parameter, whatever a title holds", () => {
    for (let count = 0; count < 1_000; count += 1) {
      const title = String.fromCodePoint(
        ...[33, 38, 61, 63, 35, 47, 43, 37, 39, 58, 0x1f600].map((at) => at + (count % 7)),
      );
      const request = requestOf({ operation: "heads", spreadsheetId, ranges: [`'${title}${count}'!A1:B2`] });
      const sent = new URLSearchParams(request.query.map((pair) => [...pair])).toString();
      expect([...new URLSearchParams(sent)]).toEqual(request.query.map((pair) => [...pair]));
      expect(request.path).toBe(`/v4/spreadsheets/${SPREADSHEET_ID}`);
    }
  });
});
