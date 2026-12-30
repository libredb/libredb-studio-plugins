/** Health, the panels and Test Connection's cautions. */
import { describe, expect, test } from "bun:test";
import { Numeral } from "../../src/answer";
import type { Ask } from "../../src/ask";
import { checkCautions } from "../../src/cautions";
import { IrisError } from "../../src/errors";
import { readHealth, readOverview, readSessions } from "../../src/monitoring";
import { catalogAnswer } from "../helpers/catalog";

const FACTS = { version: "2026.3" };
const asked: string[] = [];
const most: number[] = [];
const ask: Ask = async (sql, parameters, max) => {
  asked.push(sql);
  most.push(max);
  return (catalogAnswer({ sql, parameters } as never)?.rows ?? []).slice(0, max);
};

test("health is the version and the time of one request", async () => {
  const health = await readHealth(async () => {
    await Bun.sleep(20);
    return FACTS;
  });
  expect(health).toMatchObject({ description: "InterSystems IRIS 2026.3", databaseSize: "N/A" });
  expect(health.roundTripMs).toBeGreaterThanOrEqual(15);
});

test("the overview counts the tables and the views, and leaves the server's own out", async () => {
  expect(await readOverview(ask, FACTS, "USER")).toMatchObject({
    version: "2026.3",
    tableCount: 3,
    metrics: [
      { id: "namespace", value: "USER" },
      { id: "tables", value: 3 },
      { id: "views", value: 1 },
    ],
  });
  const large: Ask = async () => [["FOREIGN TABLE", new Numeral("7")]];
  expect((await readOverview(large, FACTS, "USER")).tableCount).toBe(7);
});

describe("the sessions", () => {
  test("are the statements that run, and none can be ended from here", async () => {
    const sessions = await readSessions(ask, "USER", 10);
    expect(sessions).toEqual([
      {
        pid: "101",
        user: "clerk",
        database: "USER",
        state: "Executing",
        activity: "active",
        query: "%sqlcq.USER.cls1",
        duration: "12.35s",
        durationMs: 12_346,
        terminable: false,
      },
      expect.objectContaining({ pid: "102", query: "", durationMs: 2 }),
    ]);
    expect(asked.at(-1)).toStartWith(
      "SELECT ProcessID, UserName, Status, ExecutionDuration || '' AS s, CachedQuery FROM",
    );
  });

  test("are at most as many as asked for", async () => {
    expect(await readSessions(ask, "USER", 1)).toHaveLength(1);
    expect(await readSessions(ask, "USER", 0)).toEqual([]);
    // The API answers every row to a request for none.
    expect(most.slice(-2)).toEqual([1, 1]);
  });
});

describe("the cautions", () => {
  const quiet: Ask = async () => [];
  const ids = async (more: object = {}, over: Ask = quiet) =>
    (await checkCautions(over, { facts: FACTS, readOnly: false, inTheClear: false, ...more })).map(({ id }) => id);

  test("name what holds for the connection", async () => {
    expect(await ids()).toEqual(["wide-api"]);
    expect(await ids({ facts: { version: "2025.1" }, readOnly: true, inTheClear: true })).toEqual([
      "version-not-tested",
      "password-in-the-clear",
      "wide-api",
      "read-only-by-account",
    ]);
  });

  test("say where the server reads a quoted name as a text, and pass another failure on", async () => {
    const fails =
      (code: number): Ask =>
      () =>
        Promise.reject(new IrisError("query", "x", { code }));
    expect(await ids({}, fails(-1))).toEqual(["wide-api", "no-delimited-identifiers"]);
    await expect(ids({}, fails(-99))).rejects.toMatchObject({ facts: { code: -99 } });
  });
});
