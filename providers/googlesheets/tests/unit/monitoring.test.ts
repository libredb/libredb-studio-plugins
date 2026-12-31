import { describe, expect, test } from "bun:test";
import { readSpreadsheet } from "../../src/metadata";
import { overviewOf, readHealth } from "../../src/monitoring";
import { gridRange } from "../helpers/cells";

describe("the check of every minute", () => {
  const checked = async (sinceHeard: number | undefined) => {
    const sent: string[] = [];
    const health = await readHealth({ sinceHeard: () => sinceHeard }, async ({ operation }) => {
      sent.push(operation);
      return {};
    });
    return { sent, health };
  };

  test("answers from a read of the last 50 seconds, and says so", async () => {
    const { sent, health } = await checked(49_999);
    expect(sent).toEqual([]);
    expect(health.description).toBe(
      "Google Sheets API v4. Google answered a read of this session within the last minute, so none was spent on this check.",
    );
    expect(health.roundTripMs).toBeUndefined();
  });

  test.each([[undefined], [50_000]])(
    "asks Google where the last answer is older or was a failure: %p",
    async (since) => {
      const { sent, health } = await checked(since);
      expect(sent).toEqual(["alive"]);
      expect(health.description).toBe("Google Sheets API v4. Google answered, and the spreadsheet can be read.");
      expect(health.roundTripMs).toBeNumber();
    },
  );
});

test("the overview counts what there is and names nothing", () => {
  const grid = { gridProperties: { rowCount: 100, columnCount: 10 } };
  const spreadsheet = readSpreadsheet({
    properties: { locale: "tr_TR", timeZone: "Europe/Istanbul" },
    sheets: [
      { properties: { title: "MARKED", ...grid }, tables: [{ name: "MARKED", range: gridRange(0, 0, 0, 2, 2) }] },
      { properties: { title: "MARKED too", sheetId: 1, hidden: true, ...grid } },
      { properties: { title: "MARKED chart", sheetId: 2, sheetType: "OBJECT" } },
    ],
    namedRanges: [{ name: "MARKED", range: gridRange(0, 0, 0, 2, 2) }],
  });
  const overview = overviewOf(spreadsheet, { readsOfTheMinute: () => 7 });
  expect(overview.metrics?.map(({ id, value }) => [id, value])).toEqual([
    ["sheets", 2],
    ["hidden-sheets", 1],
    ["tables", 1],
    ["named-ranges", 1],
    ["unread-sheets", 1],
    ["cells", 2_000],
    ["locale", "tr_TR"],
    ["time-zone", "Europe/Istanbul"],
    ["reads", 7],
  ]);
  expect(JSON.stringify(overview)).not.toContain("MARKED");
});
