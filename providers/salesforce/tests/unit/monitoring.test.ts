/** The check every minute, the panel and what Test Connection adds. By the pages on versions and the limit header. */
import { afterEach, describe, expect, test } from "bun:test";
import { type FakeSalesforce, fakeSalesforce, type SalesforceOptions } from "../helpers/fake-salesforce";
import { callContext, openContext, refusalOf, served } from "../helpers/served";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- the session before its server.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function connected(options: SalesforceOptions = {}) {
  const server: FakeSalesforce = await fakeSalesforce(options);
  const impl = served(server.port);
  const { handle, serverVersion } = await impl.open(openContext());
  cleanups.push(
    () => server.close(),
    () => impl.close(handle, callContext()),
  );
  return {
    server,
    serverVersion,
    health: () => impl.health(handle, callContext()),
    check: async () => impl.testConnection?.check?.(handle, callContext()),
    panel: async () => impl.monitoring?.panel?.(handle, { panel: "overview" }, callContext()),
  };
}

describe("the check every minute", () => {
  test("says what it proved and nothing of the sign-in, for it sends no token", async () => {
    const { server, serverVersion, health } = await connected();
    server.endSessions();
    expect(await health()).toEqual({
      databaseSize: "N/A",
      cacheHitRatio: "N/A",
      slowQueries: [],
      activeSessions: [],
      description: "The address answers and serves version 67.0. The sign-in is not part of this check.",
      roundTripMs: expect.any(Number) as never,
    });
    expect(server.requests.at(-1)?.headers.authorization).toBeUndefined();
    expect(serverVersion).toBe("Salesforce REST API 67.0");
  });

  test.each<[string, unknown, string]>([
    ["the version is gone", [{ version: "66.0" }, { version: "68.0" }], "no longer serves version 67.0"],
    ["there is none", [], "no longer serves version 67.0"],
    ["the answer is no list", { version: "67.0" }, "did not answer as the Salesforce API does"],
    ["an entry has no version", [{ version: "67.0" }, null], "did not answer as the Salesforce API does"],
    ["a page answers", "<html></html>", "did not answer as the Salesforce API does"],
  ])("fails where %s", async (_what, body, said) => {
    const { health } = await connected({
      interrupt: ({ operation }) => (operation === "versions" ? { body } : undefined),
    });
    expect(await refusalOf(health())).toMatchObject({ kind: "connection", message: expect.stringContaining(said) });
  });
});

describe("Test Connection", () => {
  test("says nothing below 80% of the org's calls, and from there on that it is so, in words that stay the same", async () => {
    const { server, check } = await connected({ used: 11_998, allowed: 15_000 });
    expect(await check()).toEqual({ cautions: [] });
    // Studio saves such a connection once a second try is answered the same words, while the count goes on rising.
    for (const more of [0, 751, 5_000]) {
      server.others(more);
      // oxlint-disable-next-line no-await-in-loop -- one try after another.
      expect(await check()).toEqual({
        cautions: [
          {
            id: "calls-high",
            text: "The org has used 80% or more of its API calls of the last 24 hours. Studio's reads count too. Monitoring shows the numbers.",
          },
        ],
      });
    }
  });

  test.each([
    [403, "API_DISABLED_FOR_ORG", "The API is not enabled for this org or this user."],
    [403, "OTHER", "The user this app runs as may not do this."],
    [404, "NOT_FOUND", "This org no longer serves version 67.0 of the API. The package needs an update."],
    [
      403,
      "REQUEST_LIMIT_EXCEEDED",
      "The org has used up its API calls, or runs too many long requests at once. Nothing was read. The count covers the last 24 hours.",
    ],
    [
      401,
      "INVALID_SESSION_ID",
      "Salesforce gave a token and its API does not take it. Look first whether the app's OAuth settings have the scope Manage user data via APIs (api).",
    ],
    [400, "OTHER", "The API did not answer a first request."],
    [502, "OTHER", "Salesforce is not available at the moment, perhaps for maintenance."],
    [503, "OTHER", "Salesforce is not available at the moment, perhaps for maintenance."],
    [429, "OTHER", "Salesforce is not available at the moment, perhaps for maintenance."],
    [
      302,
      "OTHER",
      "The address answered with a redirect, which is not followed. The My Domain may have been renamed: copy it again from Setup, My Domain.",
    ],
  ])("says what is wrong where the API answers %i %s, and none of its words", async (status, errorCode, said) => {
    const { check } = await connected({
      interrupt: ({ operation }) =>
        operation === "root" ? { status, body: [{ errorCode, message: "words of the server" }] } : undefined,
    });
    expect(await check()).toEqual({ cautions: [{ id: "api-refused", text: `The sign-in worked. ${said}` }] });
  });
});

describe("Test Connection, where a first request got no answer", () => {
  test.each<["lost" | "silent", string]>([
    ["lost", "The connection failed. Check My Domain and the network path."],
    ["silent", "Salesforce did not answer in time."],
  ])("says so in words that stay the same: %s", async (interruption, said) => {
    const server = await fakeSalesforce({
      interrupt: ({ operation }) => (operation === "root" ? interruption : undefined),
    });
    const impl = served(server.port);
    const { handle } = await impl.open(openContext());
    cleanups.push(
      () => server.close(),
      () => impl.close(handle, callContext()),
    );
    for (const deadlineMs of [300, 1_500]) {
      // oxlint-disable-next-line no-await-in-loop -- one try after another.
      expect(await impl.testConnection?.check?.(handle, callContext({ deadlineMs }))).toEqual({
        cautions: [{ id: "api-refused", text: `The sign-in worked. ${said}` }],
      });
    }
  });
});

describe("the panel", () => {
  test("shows the org's calls and the session's, and names no org and no user", async () => {
    const { panel } = await connected({ used: 100 });
    expect(await panel()).toMatchObject({
      overview: {
        version: "Salesforce REST API 67.0",
        metrics: [
          { id: "calls-used", label: "API calls used by the org (24 h)", value: 101 },
          { id: "calls-allowed", label: "API calls the org may use (24 h)", value: 15_000 },
          { id: "calls-sent", label: "API calls sent by this session", value: 1 },
        ],
      },
    });
  });

  test("costs a call only while no answer has said the count", async () => {
    const { panel, server } = await connected();
    await panel();
    await panel();
    expect(server.asked()).toEqual(["token", "root"]);
  });

  test("leaves out what no answer said", async () => {
    const { panel } = await connected({ limitHeader: () => null });
    expect(await panel()).toMatchObject({ overview: { metrics: [{ id: "calls-sent", value: 1 }] } });
  });
});
