/** The range a request reads: stated, the query's own, the last hour or none. */
import { expect, test } from "bun:test";
import { rangeOf, timesOf } from "../../src/ranges";
import { type LogRequest, readRequest } from "../../src/request";
import { scripted } from "../helpers/scripted";

const NOW = BigInt("1798754645000000000");
const HOUR = { start: NOW - BigInt(3_600_000_000_000), end: NOW };
const OWN = { start: "2026-12-31T08:00:00Z", end: "2026-12-31T08:59:59.999999999Z", hasTimeFilter: true };
const asked = async (text: string, timeRange?: unknown) => {
  const { send, requests } = scripted(timeRange === undefined ? {} : { timeRange });
  return { range: await rangeOf(send, readRequest(text, NOW) as LogRequest), requests };
};

test("a range that is stated, and the last hour, are read without a request", async () => {
  const stated = await asked("# since=1h\n_time:5m");
  expect(stated).toEqual({ range: { window: HOUR, told: HOUR, assumed: false, now: NOW }, requests: [] });
  expect(await asked("error")).toEqual({
    range: { window: HOUR, told: HOUR, assumed: true, now: NOW },
    requests: [],
  });
});

test("the query's own is the server's to tell, and is sent with none", async () => {
  const { range, requests } = await asked("_time:[2026-12-31T08:00:00Z, 2026-12-31T09:00:00Z)", OWN);
  expect(requests).toEqual([
    { route: "timeRange", params: { query: "_time:[2026-12-31T08:00:00Z, 2026-12-31T09:00:00Z)" } },
  ]);
  expect(timesOf(range.window, range.now)).toEqual({ time: "2026-12-31T22:04:05.000000000Z" });
  expect([range.told, range.assumed]).toEqual([
    { start: BigInt("1798704000000000000"), end: BigInt("1798707600000000000") },
    false,
  ]);
});

test("where _time stands for something else, the last hour is read", async () => {
  const { range } = await asked("_time:5m or x", { ...OWN, hasTimeFilter: false });
  expect(range).toEqual({ window: HOUR, told: HOUR, assumed: true, now: NOW });
});

test("an option that switches every range off leaves none to tell of", async () => {
  const { range, requests } = await asked("options(ignore_global_time_filter=true) _time:5m");
  expect([range.told, range.assumed, requests]).toEqual([undefined, false, []]);
  expect(timesOf(range.window, range.now)).toEqual({ time: "2026-12-31T22:04:05.000000000Z" });
});

test("only a side that is not open is sent", () => {
  const { start, end } = HOUR;
  const open = BigInt(1) << BigInt(63);
  expect(Object.keys(timesOf({ start, end }, NOW))).toEqual(["time", "start", "end"]);
  expect(Object.keys(timesOf({ start: -open, end }, NOW))).toEqual(["time", "end"]);
  expect(timesOf({ start, end: open }, NOW)).toEqual({
    time: "2026-12-31T22:04:05.000000000Z",
    start: "2026-12-31T21:04:05.000000000Z",
  });
});

test.each<[string, object]>([
  ["nothing", {}],
  ["no time", { ...OWN, start: 5 }],
  ["another time", { ...OWN, end: "now" }],
  ["another mark", { ...OWN, hasTimeFilter: "true" }],
])("an answer with %s is none", async (_what, answer) => {
  await expect(asked("_time:5m", answer)).rejects.toThrow("not one of VictoriaLogs");
});
