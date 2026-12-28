/** A window of rows as pages of the server: which pages are asked for, and what is cut from them. */
import { afterEach, describe, expect, test } from "bun:test";
import { readWindow } from "../../src/paging";
import { pagedList } from "../helpers/captures";
import { asked, surfaceFor, type TestSurface } from "../helpers/surface";

const opened: TestSurface[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((each) => each.close()));
});

const LIST = { route: "gateways", ids: {}, member: "gateways", order: "gateway_id" } as const;

async function windowOf(count: number, offset: number, limit: number) {
  const records = Array.from({ length: count }, (_value, at) => ({ at }));
  const under = await surfaceFor("organization", { "/gateways": pagedList("gateways", records) });
  opened.push(under);
  const { records: rows, total, changed } = await readWindow(under.surface, LIST, offset, limit);
  return { at: rows.map((row) => row.at), total, changed, pages: asked(under.server) };
}

const range = (from: number, to: number) => Array.from({ length: to - from }, (_value, at) => from + at);

describe("readWindow", () => {
  test("a window on a page's edge is one request of its own size", async () => {
    expect(await windowOf(50, 0, 20)).toEqual({
      at: range(0, 20),
      total: 50,
      changed: false,
      pages: ["/gateways?20@1"],
    });
    expect(await windowOf(50, 40, 20)).toEqual({
      at: range(40, 50),
      total: 50,
      changed: false,
      pages: ["/gateways?20@3"],
    });
    expect((await windowOf(3000, 1000, 1000)).pages).toEqual(["/gateways?1000@2"]);
  });

  test("a window off the edge is cut from the smallest page that holds it", async () => {
    // Studio asks for one row more than it shows, so its second page is never on an edge.
    for (const [offset, limit, page] of [
      [5, 20, "25@1"],
      [50, 51, "101@1"],
      [10, 11, "21@1"],
      [500, 401, "451@2"],
      [990, 20, "22@46"],
      [5000, 51, "64@79"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one window at a time, so a failure names it.
      const window = await windowOf(6000, offset, limit);
      expect(window.at).toEqual(range(offset, offset + limit));
      expect(window.pages).toEqual([`/gateways?${page}`]);
    }
  });

  test("records too large for a page of 1,000 are read page by page", async () => {
    // About 9 KB each, so 1,000 of them pass the 8 MiB one answer may hold.
    const records = Array.from({ length: 1200 }, (_value, at) => ({ at, description: "x".repeat(9_000) }));
    const under = await surfaceFor("organization", { "/gateways": pagedList("gateways", records) });
    opened.push(under);
    for (const offset of [0, 50, 100, 1_150]) {
      // oxlint-disable-next-line no-await-in-loop -- one page at a time, as a user turns them.
      const { records: rows } = await readWindow(under.surface, LIST, offset, 51);
      expect(rows.map(({ at }) => at)).toEqual(range(offset, Math.min(offset + 51, 1200)));
    }
  });

  test("Studio's next pages at its default of 500 rows are read, with records of 9 KB", async () => {
    // Studio asks for 501, the last to know whether there are more. No page of up to 1,000 holds the first of these.
    const description = "x".repeat(9_000);
    const records = Array.from({ length: 10_001 }, (_value, at) => ({ at, description }));
    const under = await surfaceFor("organization", { "/gateways": pagedList("gateways", records) });
    opened.push(under);
    for (const [offset, pages] of [
      [500, ["334@2", "334@3"]],
      [1000, ["751@2"]],
      [9500, ["527@19"]],
    ] as const) {
      const before = under.server.requests.length;
      // oxlint-disable-next-line no-await-in-loop -- one page at a time, as a user turns them.
      const { records: rows } = await readWindow(under.surface, LIST, offset, 501);
      expect(rows).toEqual(records.slice(offset, offset + 501));
      expect(asked(under.server).slice(before)).toEqual(pages.map((page) => `/gateways?${page}`));
    }
  });

  test("a window of more than 1,000 rows inside the list takes no request more than pages of 1,000 would", async () => {
    for (const [offset, limit] of [
      [1000, 1001],
      [0, 1001],
      [700, 2400],
      [0, 5000],
      [37, 4999],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one window at a time, so a failure names it.
      const { at, pages } = await windowOf(6000, offset, limit);
      expect(at).toEqual(range(offset, offset + limit));
      const most = Math.floor((offset + limit - 1) / 1000) - Math.floor(offset / 1000) + 1;
      expect(pages.length).toBeLessThanOrEqual(most);
    }
  });

  test("every page of a window is asked for in the order asked for", async () => {
    const under = await surfaceFor("organization", {
      "/gateways": pagedList(
        "gateways",
        range(0, 2500).map(() => ({})),
      ),
    });
    opened.push(under);
    await readWindow(under.surface, { ...LIST, order: "-name" }, 0, 5000);
    expect(under.server.requests.map(({ params }) => params.get("order"))).toEqual(["-name", "-name", "-name"]);
    const large = await windowOf(2500, 0, 5000);
    expect(large.at).toEqual(range(0, 2500));
    expect(large.pages).toEqual(["/gateways?1000@1", "/gateways?1000@2", "/gateways?1000@3"]);
  });

  test("reading stops at the end the server states, with no request for an empty page", async () => {
    expect((await windowOf(2000, 0, 5000)).pages).toEqual(["/gateways?1000@1", "/gateways?1000@2"]);
    expect(await windowOf(50, 60, 20)).toEqual({ at: [], total: 50, changed: false, pages: ["/gateways?20@4"] });
  });

  test("an offset past the total has no rows, whatever the server answers it", async () => {
    // The server counts a page's first row in 32 bits, so a very large offset comes round to rows of the start.
    const wrapped = { headers: { "x-total-count": "50" }, body: { gateways: [{ at: 0 }, { at: 1 }] } };
    const under = await surfaceFor("organization", { "/gateways": wrapped });
    opened.push(under);
    expect(await readWindow(under.surface, LIST, 4_000_000_000, 5)).toMatchObject({ records: [], total: 50 });
    expect(await readWindow(under.surface, LIST, 50, 5)).toMatchObject({ records: [], total: 50 });
  });

  test("a total that differs between two pages is told", async () => {
    let removed = 0;
    const under = await surfaceFor("organization", {
      "/gateways": (request, response) => {
        const list = pagedList(
          "gateways",
          range(removed, 2500).map((at) => ({ at })),
        );
        removed = 10;
        return typeof list === "function" ? list(request, response) : list;
      },
    });
    opened.push(under);
    const { records, total, changed } = await readWindow(under.surface, LIST, 0, 5000);
    expect([records.length, total, changed]).toEqual([2490, 2490, true]);
  });

  test("a page with more records than were asked for is refused", async () => {
    const gateways = Array.from({ length: 11 }, () => ({}));
    const under = await surfaceFor("organization", { "/gateways": { body: { gateways } } });
    opened.push(under);
    await expect(readWindow(under.surface, LIST, 0, 10)).rejects.toThrow("not as The Things Stack");
  });

  test("an empty answer without a total is a total of none, and rows without one leave it unknown", async () => {
    const empty = await surfaceFor("gateway");
    const untold = await surfaceFor("organization", { "/gateways": { body: { gateways: [{ at: 1 }] } } });
    opened.push(empty, untold);
    expect(await readWindow(empty.surface, LIST, 0, 10)).toEqual({ records: [], total: 0, changed: false });
    expect(await readWindow(untold.surface, LIST, 0, 10)).toEqual({
      records: [{ at: 1 }],
      total: null,
      changed: false,
    });
  });

  test("a list that is no list of records is not read as an empty one", async () => {
    for (const gateways of ["x", { a: 1 }, [1], [null]]) {
      // oxlint-disable-next-line no-await-in-loop -- one server at a time, so a failure names its case.
      const under = await surfaceFor("organization", { "/gateways": { body: { gateways } } });
      opened.push(under);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await expect(readWindow(under.surface, LIST, 0, 10)).rejects.toThrow("not as The Things Stack");
    }
  });
});
