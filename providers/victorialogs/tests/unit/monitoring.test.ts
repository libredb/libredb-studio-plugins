/** What the server states of itself: the open's version, health and the overview. */
import { describe, expect, test } from "bun:test";
import { readHealth, readOverview, readVersion, sortsByStream } from "../../src/monitoring";
import { readServerTime } from "../../src/times";
import { listed, refused, scripted } from "../helpers/scripted";

const HOUR = BigInt(3_600_000_000_000);
const windowOf = (params: Readonly<Record<string, string>> | undefined) =>
  (readServerTime(params?.end ?? "") ?? BigInt(0)) - (readServerTime(params?.start ?? "") ?? BigInt(0));
const building = (version: unknown) => ({ status: "success", data: { version } });
const FIELDS = listed("app", "env");

describe("the version", () => {
  test("is read behind a request that needs the sign-in and the tenant", async () => {
    const { send, requests } = scripted({ fields: FIELDS, buildInfo: building("v1.57.0") });
    expect(await readVersion(send)).toBe("1.57.0");
    expect(requests.map(({ route }) => route).sort()).toEqual(["buildInfo", "fields"]);
    const fields = requests.find(({ route }) => route === "fields");
    expect([fields?.params?.query, windowOf(fields?.params)]).toEqual(["*", HOUR]);
  });

  test.each([401, 403, 404])("is none where a gateway answers %i, and the open goes on", async (status) => {
    const { send } = scripted({ fields: FIELDS, buildInfo: refused(status, "buildInfo") });
    expect(await readVersion(send)).toBeUndefined();
  });

  test.each([undefined, 3, "", "1.57.0", "v1.57", "v<b>", `v1.57.0-${"x".repeat(41)}`, "v1.57.0\n"])(
    "%j is none",
    async (version) => {
      expect(await readVersion(scripted({ fields: FIELDS, buildInfo: building(version) }).send)).toBeUndefined();
    },
  );

  test("before 1.40 is refused, and so is a server that does not know the address", async () => {
    const unknown = refused(400, "buildInfo", 'unsupported path requested: "/select/buildinfo"');
    for (const buildInfo of [building("v1.39.9"), building("v1.0.0"), building("v0.40.0-victorialogs"), unknown]) {
      // oxlint-disable-next-line no-await-in-loop -- one server at a time, so a failure names it.
      await expect(readVersion(scripted({ fields: FIELDS, buildInfo }).send)).rejects.toMatchObject({
        kind: "connection",
        message: "This server is older than VictoriaLogs 1.40.0, the oldest version this provider reads.",
      });
    }
    for (const version of ["v1.40.0", "v1.40.0-cluster", "v2.0.0"]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await readVersion(scripted({ fields: FIELDS, buildInfo: building(version) }).send)).toBe(version.slice(1));
    }
  });

  test("is read where a part of the storage is gone, since a query may allow an answer without it", async () => {
    const gone = refused(
      502,
      "fields",
      'cannot obtain stream field names: cannot connect to storage node at "http://a:1/"',
    );
    const { send } = scripted({ fields: gone, buildInfo: building("v1.57.0") });
    expect(await readVersion(send)).toBe("1.57.0");
    await expect(readHealth(send, "1.57.0")).rejects.toBe(gone);
    const gateway = scripted({ fields: refused(502, "fields"), buildInfo: building("v1.57.0") });
    await expect(readVersion(gateway.send)).rejects.toMatchObject({ kind: "database" });
  });

  test("is not told of where the stream fields are refused, or the server fails", async () => {
    const wrong = scripted({ fields: refused(401, "fields"), buildInfo: building("v1.0.0") });
    await expect(readVersion(wrong.send)).rejects.toMatchObject({ kind: "authentication" });
    const other = scripted({ fields: { a: 1 }, buildInfo: building("v1.57.0") });
    await expect(readVersion(other.send)).rejects.toThrow("not one of VictoriaLogs");
    const broken = scripted({ fields: FIELDS, buildInfo: refused(500, "buildInfo") });
    await expect(readVersion(broken.send)).rejects.toMatchObject({ kind: "database" });
  });
});

test.each([
  ["1.40.0", true],
  ["1.53.1", true],
  [undefined, true],
  ["1.54.0", false],
  ["1.57.0", false],
  ["2.0.0", false],
])("a server of %s orders the newest lines by their stream too: %p", (version, sorts) => {
  expect(sortsByStream(version)).toBe(sorts);
});

test("health is one round trip that needs the sign-in", async () => {
  const { send, requests } = scripted({ fields: FIELDS });
  const health = await readHealth(send, "1.57.0");
  expect(health).toMatchObject({
    databaseSize: "N/A",
    cacheHitRatio: "N/A",
    slowQueries: [],
    activeSessions: [],
    description: "VictoriaLogs 1.57.0",
  });
  expect(health.roundTripMs).toBeGreaterThanOrEqual(0);
  expect(requests.map(({ route }) => route)).toEqual(["fields"]);
  expect((await readHealth(send, undefined)).description).toBe("VictoriaLogs");
  await expect(readHealth(scripted({ fields: refused(401, "fields") }).send, "1")).rejects.toMatchObject({
    kind: "authentication",
  });
});

describe("the overview", () => {
  const COUNTS = [{ lines: "5029", streams: "6" }];

  test("holds what can be read for the tenant, and names what is not published", async () => {
    const { send, requests } = scripted({ fields: FIELDS, query: COUNTS });
    expect(await readOverview(send, "1.57.0")).toEqual({
      version: "1.57.0",
      uptime: "N/A",
      maxConnections: 0,
      databaseSize: "N/A",
      tableCount: 0,
      tableCountSampledFrom: "not published by this server",
      indexCount: 0,
      metrics: [
        { id: "stream-fields", label: "Stream fields, last 24 hours", value: 2 },
        { id: "lines", label: "Lines, last 24 hours", value: 5_029 },
        { id: "streams", label: "Streams, last 24 hours", value: 6 },
      ],
    });
    const counting = requests.find(({ route }) => route === "query");
    expect(counting?.params?.query).toBe("* | count() lines, count_uniq(_stream_id) streams");
    expect(requests.map(({ params }) => windowOf(params))).toEqual([HOUR * BigInt(24), HOUR * BigInt(24)]);
  });

  test("leaves out counts that fail or are none", async () => {
    for (const query of [refused(403, "query"), refused(503, "query"), [], [{ lines: "x", streams: "1" }]]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer at a time, so a failure names it.
      const { version, metrics } = await readOverview(scripted({ fields: FIELDS, query }).send, undefined);
      expect([version, metrics?.map(({ id }) => id)]).toEqual(["N/A", ["stream-fields"]]);
    }
  });

  test("without the stream fields is their refusal, and a defect is one", async () => {
    const closed = scripted({ fields: refused(403, "fields"), query: COUNTS });
    await expect(readOverview(closed.send, "1")).rejects.toMatchObject({ kind: "permission" });
    const broken = scripted({ fields: FIELDS, query: new TypeError("a defect") });
    await expect(readOverview(broken.send, "1")).rejects.toThrow("a defect");
  });
});
