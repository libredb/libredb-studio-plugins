/** The whole record over the scripted server, as Studio's host calls it. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { CLIENT_EMAIL, SPREADSHEET_ID } from "../helpers/credentials";
import { fault, gridRange, number, sheet } from "../helpers/cells";
import { type FakeGoogle, fakeGoogle, googleError, spreadsheetOf } from "../helpers/fake-google-sheets";
import { callContext, openContext, refusalOf, served, wholeOf } from "../helpers/served";

let google: FakeGoogle;
let record: ReturnType<typeof served>;

beforeEach(async () => {
  google = await fakeGoogle({
    ...spreadsheetOf(
      sheet(0, "Orders", [
        ["Date", "Customer", "Total"],
        [number(46_386, "DATE"), "Ada", number(19.9, "CURRENCY")],
        [number(46_387, "DATE"), "Bo", fault("DIVIDE_BY_ZERO")],
      ]),
      sheet(1, "Archive", [["Year"], [2_025]], { hidden: true }),
    ),
    namedRanges: [{ name: "Rates", range: gridRange(0, 1, 2, 3, 3) }],
  });
  record = served(google.port);
});
afterEach(() => google.close());

describe("an open", () => {
  test("says the version of the API, and everything behind it answers", async () => {
    const { handle, serverVersion } = await record.open(openContext());
    expect(serverVersion).toBe("Google Sheets API v4");
    expect(await record.testConnection!.check!(handle, callContext())).toEqual({ cautions: [] });
    expect((await record.health(handle, callContext())).description).toStartWith("Google Sheets API v4.");
    const { counts } = (await record.objects!.tree!(handle, { action: "count", container: [] }, callContext())) as {
      counts: object;
    };
    expect(counts).toEqual({ sheet: { count: 2 }, table: { count: 0 }, range: { count: 1 } });
    const answer = await record.console!.execute!(
      handle,
      { statement: '{"sheet": "Orders"}', page: { limit: 501, offset: 0 } },
      callContext(),
    );
    expect(answer.pageApplied).toBe(true);
    expect(await wholeOf(answer)).toMatchObject({
      columns: ["Date", "Customer", "Total"],
      rows: [
        ["2026-12-30", "Ada", 19.9],
        ["2026-12-31", "Bo", "#DIV/0!"],
      ],
      warnings: ["1 cell holds an error of a formula: C3."],
    });
    const panel = await record.monitoring!.panel!(handle, { panel: "overview" }, callContext());
    expect(JSON.stringify(panel)).toContain('"hidden-sheets"');
    await record.close(handle, callContext());
  });

  test("without the egress service dials nothing", async () => {
    const { kind, message } = await refusalOf(record.open(openContext({ egress: null })));
    expect(kind).toBe("config");
    expect(message).toContain("dials nothing");
    expect(google.assertions).toEqual([]);
  });

  test("with a wrong key or address is refused before anything is sent", async () => {
    for (const connection of [{ password: "{}" }, { database: "https://example.org/" }] as Record<string, string>[]) {
      const { kind, message } = await refusalOf(record.open(openContext({ connection })));
      expect(kind).toBe("config");
      expect(message).toEndWith("Nothing was sent.");
    }
    expect(google.assertions).toEqual([]);
  });

  test("of a file that is not shared says where the address to share with stands, and does not say it", async () => {
    google.shared = false;
    const refusal = await refusalOf(record.open(openContext()));
    expect(refusal).toMatchObject({ kind: "permission", engineCode: "PERMISSION_DENIED" });
    expect(refusal.message).toContain("add the client_email of the key file as Viewer");
    expect(refusal.message).not.toContain(CLIENT_EMAIL);
  });

  test("whose API is not enabled says so", async () => {
    google.instead = () => googleError(403, "PERMISSION_DENIED", { reason: "SERVICE_DISABLED" });
    expect(await refusalOf(record.open(openContext()))).toMatchObject({
      kind: "permission",
      engineCode: "SERVICE_DISABLED",
      message: expect.stringContaining("is not enabled"),
    });
  });
});

test("a refused request says that it was not sent", async () => {
  const { handle } = await record.open(openContext());
  const execute = record.console!.execute!(handle, { statement: "SELECT 1", page: { unlimited: true } }, callContext());
  expect(await refusalOf(execute)).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
  await record.close(handle, callContext());
});

test("nothing that leaves the record names the spreadsheet, the account or the project", async () => {
  const { handle } = await record.open(openContext());
  const said = [
    await record.health(handle, callContext()),
    await record.monitoring!.panel!(handle, { panel: "overview" }, callContext()),
  ];
  const refusals = [];
  for (const [code, status] of [
    [400, "INVALID_ARGUMENT"],
    [403, "PERMISSION_DENIED"],
    [404, "NOT_FOUND"],
    [429, "RESOURCE_EXHAUSTED"],
    [503, "UNAVAILABLE"],
  ] as const) {
    google.instead = ({ ranges }) => (ranges.length > 0 ? googleError(code, status) : undefined);
    const run = record.console!.execute!(
      handle,
      { statement: '{"sheet": "Orders"}', page: { unlimited: true } },
      callContext(),
    );
    // oxlint-disable-next-line no-await-in-loop -- the server's one answer is set for one run at a time.
    refusals.push(await refusalOf(run));
  }
  const text = JSON.stringify([said, refusals]);
  for (const hidden of [SPREADSHEET_ID, CLIENT_EMAIL, "4711", "Orders", "Archive", "ya29"]) {
    expect(text).not.toContain(hidden);
  }
  await record.close(handle, callContext());
});
