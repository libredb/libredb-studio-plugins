/** What the open, health and the overview read of a server, none of it with a statement, and the cautions of a check. */
import { afterEach, describe, expect, test } from "bun:test";
import { cautionsOf } from "../../src/cautions";
import type { DremioRequest } from "../../src/client";
import { readHealth, readOverview } from "../../src/monitoring";
import { openServer } from "../../src/opening";
import { type FakeAnswer, type FakeEntry, refusal as refusedWith } from "../helpers/fake-dremio";
import { refusal, type Statements, statements, type StatementsOptions } from "../helpers/statements";

const open: Statements[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((each) => each.close()));
});
async function on(options: StatementsOptions = {}): Promise<Statements> {
  const made = await statements(options);
  open.push(made);
  return made;
}
const bounds = () => ({ signal: new AbortController().signal, deadline: Date.now() + 5_000 });
const catalog: readonly FakeEntry[] = [
  { path: ["Business"], type: "CONTAINER", containerType: "SPACE" },
  { path: ["lake"], type: "CONTAINER", containerType: "SOURCE" },
  { path: ["nas"], type: "CONTAINER", containerType: "SOURCE" },
  { path: ["@ada.example"], type: "CONTAINER", containerType: "HOME" },
];

describe("the open", () => {
  const stated = async (info?: FakeAnswer) => {
    const { server, session } = await on(info === undefined ? {} : { info });
    const answer = await openServer(session.client, bounds());
    expect(server.asked()).toEqual(["top", "info"]);
    return answer;
  };

  test("reads the top level and the version", async () => {
    expect(await stated()).toEqual({ version: "26.0.5-202501010000000000-abcdef01", clusterType: undefined });
    expect(await stated({ body: { version: "27.0.0", clusterType: "YARN" } })).toEqual({
      version: "27.0.0",
      clusterType: "YARN",
    });
  });

  test("does without a version that is not stated", async () => {
    for (const info of [{ body: {} }, { body: { version: 1 } }, { status: 404, body: "" }, { body: "<html>" }]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so a failure names its case.
      expect(await stated(info)).toEqual({ version: undefined, clusterType: undefined });
    }
    expect((await stated({ body: { version: "x".repeat(1_000) } })).version).toHaveLength(128);
  });

  test("fails where the top level is not shown or the time is over", async () => {
    const refused = await on({ interrupt: ({ operation }) => (operation === "top" ? { body: {} } : undefined) });
    expect((await refusal(openServer(refused.session.client, bounds()))).kind).toBe("connection");
    const silent = await on({ interrupt: ({ operation }) => (operation === "info" ? "silent-after" : undefined) });
    const soon = { ...bounds(), deadline: Date.now() + 100 };
    expect((await refusal(openServer(silent.session.client, soon))).kind).toBe("timeout");
  });
});

test("health says how long an answer took, and fails with the server", async () => {
  const { session, server } = await on({ catalog });
  const scope = { send: (request: DremioRequest) => session.client.send(request, bounds()), context: undefined };
  const health = await readHealth(scope, "26.0.5");
  expect(health).toMatchObject({ description: "Dremio 26.0.5", activeSessions: [], slowQueries: [] });
  expect(health.roundTripMs).toBeGreaterThanOrEqual(0);
  expect((await readHealth(scope, undefined)).description).toBe("Dremio");
  expect(server.asked()).toEqual(["top", "top"]);
  const down = await on({ interrupt: () => refusedWith(500, "away") });
  const lost = { send: (request: DremioRequest) => down.session.client.send(request, bounds()), context: undefined };
  expect((await refusal(readHealth(lost, undefined))).message).toBe("Dremio could not answer: away.");
});

test("the overview counts the spaces and the sources, and no table as if it had", async () => {
  const { session } = await on({ catalog });
  const scope = { send: (request: DremioRequest) => session.client.send(request, bounds()), context: undefined };
  const overview = await readOverview(scope, Promise.resolve({ version: "26.0.5", clusterType: "YARN" }));
  expect(overview).toMatchObject({ version: "Dremio 26.0.5", tableCount: 0 });
  expect(overview.metrics).toEqual([
    { id: "spaces", label: "Spaces", value: 1 },
    { id: "sources", label: "Sources", value: 2 },
    { id: "cluster", label: "Cluster", value: "YARN" },
  ]);
  const unknown = await readOverview(scope, Promise.resolve({ version: undefined, clusterType: undefined }));
  expect(unknown.version).toBe("not stated");
  expect(unknown.metrics).toHaveLength(2);
});

test("a check says which version was not measured, and what holds a read-only connection", () => {
  const ids = (version: string | undefined, readOnly: boolean) => cautionsOf(version, readOnly).map(({ id }) => id);
  expect(ids("26.0.5-2025", false)).toEqual([]);
  expect(ids("26.0.5-2025", true)).toEqual(["own-check-only"]);
  expect(ids("27.0.0", false)).toEqual(["not-measured-version"]);
  expect(ids(undefined, true)).toEqual(["not-measured-version", "own-check-only"]);
  expect(cautionsOf("27.0.0", false)[0]?.text).toBe("This Dremio is 27.0.0. The package was measured on 26.0.5.");
});
