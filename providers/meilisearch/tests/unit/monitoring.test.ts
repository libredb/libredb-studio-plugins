/** Health and the panels: a figure the server does not state, or this key may not read, is never a 0. */
import { describe, expect, test } from "bun:test";
import { readHealth, readOverview, readTables } from "../../src/monitoring";
import { capturedSend, VERSIONS } from "../helpers/captures";
import { NOT_ALLOWED, refused, scripted } from "../helpers/scripted";

const shows = (text: string) => text;

describe.each(VERSIONS)("the captured answers of %s", (version) => {
  test("are the overview and the tables", async () => {
    const { send } = capturedSend(version);
    const overview = await readOverview(send, shows);
    expect(overview).toMatchObject({ version, uptime: "N/A", tableCount: 6, indexCount: 0 });
    expect(overview.databaseSizeBytes).toBeGreaterThan(1_000_000);
    expect(overview.metrics?.map(({ id, value }) => [id, id === "used-size" ? "some" : value])).toEqual([
      ["indexes", 6],
      ["documents", 5_006],
      ["used-size", "some"],
      ["waiting-tasks", 0],
      ["running-tasks", 0],
    ]);
    const tables = await readTables(send);
    expect(tables[0]).toMatchObject({ schemaName: "", tableName: "movies", rowCount: 5_000, tableSizeBytes: 294_912 });
    // The older version states no size of what is built over the documents.
    expect(tables[0]?.indexSizeBytes === undefined).toBe(version === "1.35.1");
    expect(tables[0]?.totalSizeBytes).toBe(tables[0]?.indexSizeBytes ?? 294_912);
  });

  test("are the overview of a key that may read a part of it", async () => {
    const { send } = capturedSend(version, ({ route }) => route !== "version");
    expect(await readOverview(send, shows)).toMatchObject({ version, databaseSize: "N/A", metrics: [] });
  });
});

test("an overview nothing of which may be read is refused with what the key lacks", async () => {
  const none = { version: NOT_ALLOWED(), stats: NOT_ALLOWED(), tasks: NOT_ALLOWED() };
  await expect(readOverview(scripted(none).send, shows)).rejects.toMatchObject({
    kind: "permission",
    message: "This key may not read the server's version, statistics or tasks.",
  });
  await expect(
    readOverview(scripted({ ...none, stats: refused(500, "internal", "broken") }).send, shows),
  ).rejects.toThrow("broken");
});

test("the tables are the hundred with the most documents, and a size that is not stated is left out", async () => {
  const indexes = Object.fromEntries(Array.from({ length: 150 }, (_, at) => [`i${at}`, { numberOfDocuments: at }]));
  const tables = await readTables(scripted({ stats: { indexes: { ...indexes, none: {} } } }).send);
  expect(tables).toHaveLength(100);
  expect(tables[0]).toEqual({ schemaName: "", tableName: "i149", rowCount: 149, totalSize: "N/A", totalSizeBytes: 0 });
  const [alone] = await readTables(scripted({ stats: { indexes: { none: {} } } }).send);
  expect(alone).not.toHaveProperty("rowCount");
  await expect(readTables(scripted({ stats: {} }).send)).rejects.toThrow("not one of Meilisearch");
});

describe("health", () => {
  test("is the server's own word, with its version where the key may read it", async () => {
    const health = { status: "available" };
    const said = await readHealth(scripted({ health, version: { pkgVersion: "1.60.2" } }).send, shows);
    expect(said.description).toBe("Meilisearch 1.60.2");
    expect(said.roundTripMs).toBeGreaterThanOrEqual(0);
    expect((await readHealth(scripted({ health, version: NOT_ALLOWED() }).send, shows)).description).toBe(
      "Meilisearch",
    );
  });

  test("a server that is not available fails it", async () => {
    await expect(readHealth(scripted({ health: { status: "no" } }).send, shows)).rejects.toMatchObject({
      kind: "database",
      message: "The server says that it is not available.",
    });
  });
});
