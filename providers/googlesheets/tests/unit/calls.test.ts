/**
 * What each act costs of Google's 60 reads a minute, counted by the server. `docs/googlesheets.md` states the same
 * numbers, and so does the table here.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { gridRange, sheet } from "../helpers/cells";
import { spreadsheetOf } from "../helpers/fake-google-sheets";
import { callContext } from "../helpers/served";
import { openSession, type Session } from "../helpers/session";

let session: Session;
let counted = 0;
/** The reads since it was last asked. */
const reads = () => {
  const since = session.google.reads.length - counted;
  counted += since;
  return since;
};
const file = () => ({
  ...spreadsheetOf(
    sheet(
      0,
      "Orders",
      [
        ["Id", "Name", "Total"],
        [1, "Ada", 5],
      ],
      { tables: [{ name: "T", range: gridRange(0, 0, 0, 2, 3) }] },
    ),
    sheet(1, "Other", [["Id"], [1]]),
  ),
  namedRanges: [{ name: "R", range: gridRange(0, 0, 0, 2, 2) }],
});

beforeEach(async () => {
  counted = 0;
  session = await openSession(file());
});
afterEach(() => session.close());

const root = { container: [] };
const page = { limit: 501, offset: 0 };
const health = () => session.record.health(session.handle, callContext());
const columnsOfAll = async () => {
  for (const kind of ["sheet", "table", "range"]) await session.tree({ action: "describeMany", ...root, kind });
};

test("an open is one read and one sign-in, and Test Connection asks nothing more", async () => {
  expect(reads()).toBe(1);
  expect(session.google.assertions).toHaveLength(1);
  await session.record.testConnection!.check!(session.handle, callContext());
  expect(reads()).toBe(0);
});

test("the tree costs nothing while the names are held, and the columns of all objects one read", async () => {
  reads();
  await session.tree({ action: "count", ...root });
  for (const kind of ["sheet", "table", "range"]) await session.tree({ action: "list", ...root, kind });
  expect(reads()).toBe(0);
  await columnsOfAll();
  expect(reads()).toBe(1);
  await session.tree({ action: "describe", path: ["sheet:Orders"], kind: "sheet" });
  expect(reads()).toBe(0);
});

test("the columns of the three kinds asked for at once are one read too", async () => {
  reads();
  await Promise.all(["sheet", "table", "range"].map((kind) => session.tree({ action: "describeMany", ...root, kind })));
  expect(reads()).toBe(1);
});

test("one object's columns, before all were read, are one read", async () => {
  reads();
  await session.tree({ action: "describe", path: ["sheet:Orders"], kind: "sheet" });
  expect(reads()).toBe(1);
});

test("a click, a page and the next one are one read each", async () => {
  reads();
  for (const request of [{ sheet: "Orders" }, { table: "T" }, { range: "R" }]) {
    await session.read(request, { page });
    expect(reads()).toBe(1);
  }
  await session.read({ sheet: "Orders" }, { page: { limit: 501, offset: 500 } });
  expect(reads()).toBe(1);
});

test('"columns" cost one read where the heads are held, and two where they are not', async () => {
  reads();
  await session.read({ sheet: "Orders", columns: ["Total"] }, { page });
  expect(reads()).toBe(2);
  await columnsOfAll();
  reads();
  for (const request of [{ sheet: "Orders" }, { table: "T" }, { range: "R", headerRow: 0 }]) {
    await session.read({ ...request, columns: ["range" in request ? "B" : "Total"] }, { page });
    expect(reads()).toBe(1);
  }
});

test("the overview costs nothing while the names are held", async () => {
  reads();
  await session.record.monitoring!.panel!(session.handle, { panel: "overview" }, callContext());
  expect(reads()).toBe(0);
});

test("the check of every minute costs nothing right after a read, and one behind a failed one", async () => {
  reads();
  await health();
  expect(reads()).toBe(0);
  session.google.shared = false;
  await session.read({ sheet: "Orders" }).catch(() => undefined);
  reads();
  expect(await health().catch((error: Error) => error.message)).toContain("not shared");
  expect(reads()).toBe(1);
  session.google.shared = true;
  await health();
  expect(reads()).toBe(1);
  await health();
  expect(reads()).toBe(0);
});

test("opening a connection in Studio, in two sessions, and clicking a sheet are four reads", async () => {
  const tree = session;
  await columnsOfAll();
  const editor = await openSession(file());
  await editor.read({ sheet: "Orders" }, { page });
  expect(tree.google.reads.length + editor.google.reads.length).toBe(4);
  await editor.close();
});

test("a request that is refused by its text costs nothing", async () => {
  reads();
  await session.execute({ sheet: "Orders", colums: ["a"] }).catch(() => undefined);
  expect(reads()).toBe(0);
});
