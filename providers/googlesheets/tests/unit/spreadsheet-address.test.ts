import { describe, expect, test } from "bun:test";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { ADDRESS, ADDRESS_SENTENCE, readSpreadsheetId } from "../../src/spreadsheet-address";
import { SPREADSHEET_ID as ID } from "../helpers/credentials";
import { failure } from "../helpers/failure";

const PAGE = "https://docs.google.com/spreadsheets";
const TAKEN = [
  ID,
  `  ${ID}\n`,
  `${PAGE}/d/${ID}`,
  `${PAGE}/d/${ID}/`,
  `${PAGE}/d/${ID}/edit`,
  `${PAGE}/d/${ID}/edit?gid=12#gid=12`,
  `${PAGE}/d/${ID}?usp=sharing`,
  `${PAGE}/d/${ID}#gid=0`,
  `${PAGE}/u/0/d/${ID}/edit`,
];
const REFUSED = [
  "",
  "Orders",
  "a".repeat(19),
  "a".repeat(129),
  `${PAGE}/d/e/2PACX-${ID}/pubhtml`,
  `${PAGE}/d/${ID.slice(0, 10)}/edit`,
  `http://docs.google.com/spreadsheets/d/${ID}/edit`,
  `https://docs.google.com.example.org/spreadsheets/d/${ID}/edit`,
  `https://docs.google.com@example.org/spreadsheets/d/${ID}/edit`,
  `https://example.org/spreadsheets/d/${ID}/edit`,
  `https://docs.google.com/document/d/${ID}/edit`,
  `${PAGE}/d/../${ID}`,
  `${PAGE}/d/%2F${ID}`,
  `${ID}%2F..`,
  `${ID}é`,
  `${ID} ${ID}`,
  `${ID}:batchUpdate`,
  `${PAGE}/d/${ID}/edit an`,
  `${PAGE}/d/${ID}/${"x".repeat(1_001)}`,
];

describe("the address of a spreadsheet", () => {
  test.each(TAKEN.map((text) => [text]))("%j names it", (text) => {
    expect(readSpreadsheetId(text)).toBe(ID);
  });

  test.each(REFUSED.map((text) => [text]))("%j is refused, and not repeated", async (text) => {
    const { kind, message } = await failure(() => readSpreadsheetId(text));
    expect(kind).toBe("config");
    expect(message).toEndWith("Nothing was sent.");
    if (text !== "") expect(message).not.toContain(text);
  });

  test("the dialog refuses with the same pattern and the same sentence", () => {
    const rule = manifest.engines[0]!.connection.fieldRules.find(({ field }) => field === "database");
    // The source of an expression writes its slashes escaped, and the manifest's is a plain text.
    const source = ADDRESS.source.replaceAll("\\/", "/");
    expect(rule?.format).toEqual({ pattern: { source, flags: "" }, sentence: ADDRESS_SENTENCE });
  });
});
