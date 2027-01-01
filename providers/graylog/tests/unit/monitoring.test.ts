/** What the server states of itself: the open's version, health and the overview. */
import { describe, expect, test } from "bun:test";
import { readHealth, readOverview, readVersion } from "../../src/monitoring";
import { failureOf } from "../../src/refusals";
import { RED, refused, scripted, searchAnswer, searchOf } from "../helpers/scripted";
import type { ApiRequest } from "../../src/routes";

const STREAMS = { streams: [{ id: "6b371bce449fd658c3ae41f6", title: "Shop", disabled: false }] };
const found = (total: unknown) => (request: ApiRequest) =>
  searchAnswer(request, { messages: [], total_results: total });

describe("the version", () => {
  test.each([
    ["7.2.3+5f4a1b2", "7.2.3"],
    ["6.0.14", "6.0.14"],
    ["7.3.0-rc.1+abc", "7.3.0-rc.1"],
  ])("%s is %s", async (stated, version) => {
    const { send, requests } = scripted({ system: { version: stated } });
    expect(await readVersion(send)).toBe(version);
    expect(requests).toEqual([{ route: "system" }]);
  });

  test("anything else is another server", async () => {
    for (const version of [undefined, 7, "", "7.2", "<b>", `7.2.3${"x".repeat(61)}`, "7.2.3\n", "1234.1.1"]) {
      // oxlint-disable-next-line no-await-in-loop -- one version at a time, so a failure names it.
      await expect(readVersion(scripted({ system: { version } }).send)).rejects.toThrow("not one of Graylog");
    }
    await expect(readVersion(scripted({ system: [] }).send)).rejects.toThrow("not one of Graylog");
  });

  test("is not read where the sign-in is refused, or the path is another", async () => {
    await expect(readVersion(scripted({ system: refused(401, "system") }).send)).rejects.toMatchObject({
      kind: "authentication",
    });
    await expect(readVersion(scripted({}).send)).rejects.toThrow("Check Path prefix.");
  });
});

test("health is one round trip that needs the sign-in", async () => {
  const { send, requests } = scripted({ system: { version: "7.2.3+x" } });
  const health = await readHealth(send);
  expect(health).toMatchObject({
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: "Graylog 7.2.3",
  });
  expect(health.roundTripMs).toBeGreaterThanOrEqual(0);
  expect(requests.map(({ route }) => route)).toEqual(["system"]);
});

describe("the overview", () => {
  test("holds what the server tells this sign-in", async () => {
    const { send, requests } = scripted({ streams: STREAMS, storage: RED, search: found(1_234) });
    expect(await readOverview(send, "7.2.3")).toEqual({
      version: "7.2.3",
      uptime: "N/A",
      maxConnections: 0,
      databaseSize: "N/A",
      tableCount: 1,
      indexCount: 0,
      metrics: [
        { id: "streams", label: "Streams this sign-in may read", value: 1 },
        { id: "storage", label: "Storage", value: "red" },
        { id: "shards", label: "Shards without a place", value: 1 },
        { id: "messages", label: "Messages, last 24 hours", value: 1_234 },
      ],
    });
    const search = requests.find(({ route }) => route === "search");
    const { query, from, to, type } = searchOf(search as ApiRequest);
    expect([query, Date.parse(to) - Date.parse(from), type.limit]).toEqual(["*", 86_400_000, 1]);
    expect(requests).toHaveLength(3);
  });

  test("leaves a figure out that is refused", async () => {
    const reader = await readOverview(
      scripted({ streams: STREAMS, storage: refused(403, "storage"), search: found(5) }).send,
      "7.2.3",
    );
    expect(reader.metrics?.map(({ id }) => id)).toEqual(["streams", "messages"]);
    const limited = failureOf(
      { execution: {}, results: {}, errors: [{ description: "Search out of allowed time range limit" }] },
      { request: { route: "search" }, basePath: "", secretForms: [] },
    );
    const short = await readOverview(scripted({ streams: STREAMS, search: limited }).send, "7.2.3");
    expect(short.metrics?.map(({ id }) => id)).toEqual(["streams", "storage", "shards"]);
    const lonely = await readOverview(
      scripted({ streams: refused(403, "streams"), search: refused(403, "search") }).send,
      "7.2.3",
    );
    expect(lonely).toMatchObject({ tableCount: 0, tableCountSampledFrom: "not told to this sign-in" });
    expect(lonely.metrics?.map(({ id }) => id)).toEqual(["storage", "shards"]);
  });

  test("refused in every part is the first refusal, and a failure in one is one", async () => {
    const all = scripted({
      streams: refused(403, "streams"),
      storage: refused(403, "storage"),
      search: refused(403, "search"),
    });
    await expect(readOverview(all.send, "7.2.3")).rejects.toMatchObject({ kind: "permission" });
    const broken = scripted({ streams: STREAMS, storage: refused(500, "storage"), search: found(5) });
    await expect(readOverview(broken.send, "7.2.3")).rejects.toMatchObject({ kind: "database" });
  });
});
