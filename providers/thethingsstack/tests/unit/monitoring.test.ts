/** Health and the overview: one small request for the first, the counts a key can read for the second. */
import { afterEach, describe, expect, test } from "bun:test";
import { readHealth, readOverview } from "../../src/monitoring";
import { capturedBody, type KeyOwner } from "../helpers/captures";
import { errorAnswer, type Handler } from "../helpers/fake-server";
import { asked, surfaceFor, type TestSurface } from "../helpers/surface";

const opened: TestSurface[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((each) => each.close()));
});

async function under(owner: KeyOwner, changed: Record<string, Handler> = {}) {
  const surface = await surfaceFor(owner, changed);
  opened.push(surface);
  return surface;
}

describe("health", () => {
  test("asks who the key is, and names the kind of its owner and no id", async () => {
    const { server, surface } = await under("organization");
    const health = await readHealth(surface);
    expect(health.description).toBe("API key of an organization");
    expect(health.roundTripMs).toBeGreaterThanOrEqual(0);
    expect(health).toMatchObject({ databaseSize: "N/A", cacheHitRatio: "N/A", slowQueries: [], activeSessions: [] });
    expect(JSON.stringify(health)).not.toContain("acme");
    expect(asked(server)).toEqual(["/auth_info"]);
    expect((await readHealth((await under("gateway")).surface)).description).toBe("API key of a gateway");
  });

  test("fails when the key was deleted", async () => {
    const gone = errorAnswer(401, "pkg/identityserver:api_key_not_found");
    const { surface } = await under("application", { "/auth_info": gone });
    await expect(readHealth(surface)).rejects.toThrow("did not accept this API key");
  });
});

describe("the overview", () => {
  const metrics = async (owner: KeyOwner, changed: Record<string, Handler> = {}) => {
    const { metrics: found } = await readOverview((await under(owner, changed)).surface);
    return found?.map(({ label, value }) => [label, value]);
  };

  test("counts what each key can list", async () => {
    expect(await metrics("application")).toEqual([["End devices", 6]]);
    expect(await metrics("organization")).toEqual([
      ["Applications", 1],
      ["Gateways", 3],
    ]);
  });

  test("says whether a gateway's key's gateway is connected", async () => {
    expect(await metrics("gateway")).toEqual([["Connected", "Yes"]]);
    const never = errorAnswer(404, "pkg/gatewayserver:not_connected");
    expect(await metrics("gateway", { "/gs/gateways/gw1/connection/stats": never })).toEqual([["Connected", "No"]]);
    // A server with a cache service answers the ended connection instead.
    const gone = { body: capturedBody("/gs/gateways/gw-gone/connection/stats") };
    expect(await metrics("gateway", { "/gs/gateways/gw1/connection/stats": gone })).toEqual([["Connected", "No"]]);
  });

  test("leaves out a count the key may not read, and fails on any other failure", async () => {
    const forbidden = errorAnswer(403, "pkg/auth/rights:insufficient_organization_rights");
    expect(await metrics("organization", { "/applications": forbidden })).toEqual([["Gateways", 3]]);
    await expect(metrics("organization", { "/applications": { status: 500, body: {} } })).rejects.toThrow("HTTP 500");
  });

  test("states no version and no uptime, which no route it may use answers", async () => {
    const { version, uptime, tableCount, indexCount } = await readOverview((await under("application")).surface);
    expect({ version, uptime, tableCount, indexCount }).toEqual({
      version: "N/A",
      uptime: "N/A",
      tableCount: 0,
      indexCount: 0,
    });
  });
});
