/** What the server states of itself: the open's version, health and the overview. */
import { describe, expect, test } from "bun:test";
import { asksTwice, readHealth, readOverview, readVersion } from "../../src/monitoring";
import { refused, scripted } from "../helpers/scripted";

const LIMITS = { limits: { max_entries_limit_per_query: 5_000, max_query_series: 500, retention_period: "0s" } };
const DETECTED = {
  detectedLabels: [
    { label: "app", cardinality: 9 },
    { label: "env", cardinality: 2 },
  ],
};
const windowOf = (params: Readonly<Record<string, string>> | undefined) =>
  BigInt(params?.end ?? 0) - BigInt(params?.start ?? 0);

describe("the version", () => {
  test("is read behind a request that needs the sign-in and the tenant", async () => {
    const { send, requests } = scripted({ labels: [], buildInfo: { version: "3.7.11", goVersion: "" } });
    expect(await readVersion(send)).toBe("3.7.11");
    expect(requests.map(({ route }) => route).sort()).toEqual(["buildInfo", "labels"]);
    expect(windowOf(requests.find(({ route }) => route === "labels")?.params)).toBe(BigInt(3_600_000_000_000));
  });

  test.each([401, 403, 404])("is none where a gateway answers %i, and the open goes on", async (status) => {
    expect(await readVersion(scripted({ labels: [], buildInfo: refused(status, "buildInfo") }).send)).toBeUndefined();
  });

  test.each([undefined, 3, "", "<b>", "x".repeat(61), "3.7\n"])("%j is none", async (version) => {
    expect(await readVersion(scripted({ labels: [], buildInfo: { version } }).send)).toBeUndefined();
  });

  test("is not read where the labels are refused, or the server fails", async () => {
    const wrong = scripted({ labels: refused(401, "labels"), buildInfo: { version: "3.7.11" } });
    await expect(readVersion(wrong.send)).rejects.toMatchObject({ kind: "authentication" });
    const other = scripted({ labels: { a: 1 }, buildInfo: { version: "3.7.11" } });
    await expect(readVersion(other.send)).rejects.toThrow("not one of Loki");
    const broken = scripted({ labels: [], buildInfo: refused(500, "buildInfo") });
    await expect(readVersion(broken.send)).rejects.toMatchObject({ kind: "database" });
  });
});

test("health is one round trip that needs the sign-in", async () => {
  const { send, requests } = scripted({ labels: [] });
  const health = await readHealth(send, "3.7.11");
  expect(health).toMatchObject({
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: "Loki 3.7.11",
  });
  expect(health.roundTripMs).toBeGreaterThanOrEqual(0);
  expect(requests.map(({ route }) => route)).toEqual(["labels"]);
  expect((await readHealth(send, undefined)).description).toBe("Loki");
  await expect(readHealth(scripted({ labels: refused(401, "labels") }).send, "3")).rejects.toMatchObject({
    kind: "authentication",
  });
});

describe("the overview", () => {
  test("holds what the server publishes, and names what it does not", async () => {
    const { send, requests } = scripted({ labels: ["app", "env"], detectedLabels: DETECTED, limits: LIMITS });
    expect(await readOverview(send, "3.7.11")).toEqual({
      version: "3.7.11",
      uptime: "N/A",
      maxConnections: 0,
      databaseSize: "N/A",
      tableCount: 11,
      tableCountSampledFrom:
        "the server's estimate for the last 24 hours, without labels whose values are all numbers or ids",
      indexCount: 0,
      metrics: [
        { id: "labels", label: "Labels", value: 2 },
        { id: "line-limit", label: "Most lines a request", value: 5_000 },
        { id: "series-limit", label: "Most series a query", value: 500 },
      ],
    });
    expect(requests.map(({ route }) => route).sort()).toEqual(["detectedLabels", "labels", "limits"]);
  });

  test("leaves a figure out that is refused or is none", async () => {
    const older = await readOverview(scripted({ labels: ["app"], detectedLabels: DETECTED }).send, undefined);
    expect(older).toMatchObject({ version: "N/A", tableCount: 11, metrics: [{ id: "labels", value: 1 }] });
    const closed = await readOverview(
      scripted({ labels: [], limits: { limits: { max_entries_limit_per_query: 0, max_query_series: "x" } } }).send,
      "3",
    );
    expect(closed).toMatchObject({
      tableCount: 0,
      tableCountSampledFrom: "not published by this server",
      metrics: [{ id: "labels", value: 0 }],
    });
  });

  test("refused in every part is the first refusal, and a failure in one is one", async () => {
    await expect(readOverview(scripted({ labels: refused(403, "labels") }).send, "3")).rejects.toMatchObject({
      kind: "permission",
    });
    const broken = scripted({ labels: [], detectedLabels: refused(500, "detectedLabels"), limits: LIMITS });
    await expect(readOverview(broken.send, "3")).rejects.toMatchObject({ kind: "database" });
  });
});

test.each([
  ["3.0.0", true],
  ["3.6.12", true],
  ["2.9.10", true],
  [undefined, true],
  ["main-1a2b3c4", true],
  ["3.7.0", false],
  ["3.7.11", false],
  ["3.10.1", false],
  ["4.0.0", false],
])("a full answer of a server of %s is asked for again: %p", (version, twice) => {
  expect(asksTwice(version)).toBe(twice);
});
