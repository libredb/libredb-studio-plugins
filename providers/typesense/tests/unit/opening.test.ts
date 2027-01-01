/** The open's question, for each kind of key a server may have been given. */
import { describe, expect, test } from "bun:test";
import { openServer } from "../../src/opening";
import type { RouteName, TypesenseRequest } from "../../src/routes";
import { capturedSend, VERSIONS } from "../helpers/captures";
import { NO_COLLECTION, NO_ROUTE, NOT_ALLOWED, refused, scripted } from "../helpers/scripted";

const shows = (text: string) => text;
type Replies = Parameters<typeof scripted>[0];
const HEALTHY = { health: { ok: true } };
const refuses = (...routes: RouteName[]): Replies =>
  Object.fromEntries(routes.map((route) => [route, NOT_ALLOWED({ route, name: "x" })]));

async function opened(replies: Replies, rest: { hasKey?: boolean; collection?: string } = {}) {
  const { send, routes, bodies } = scripted({ ...HEALTHY, ...replies });
  const { hasKey = true, collection } = rest;
  const outcome = await openServer(send, { shows, hasKey, collection }).then(
    (version) => ({ version }),
    ({ kind, message }: { kind: string; message: string }) => ({ kind, message }),
  );
  return { outcome, routes: routes(), bodies: bodies() };
}
const FOUND = { results: [{ found: 0, hits: [] }] };

test.each(VERSIONS)("%s is open once it says its version", async (version) => {
  const { send, asked } = capturedSend(version);
  expect(await openServer(send, { shows, hasKey: true, collection: undefined })).toBe(version);
  expect(asked).toEqual(["GET /health", "GET /debug"]);
});

describe("a key that may not read the version", () => {
  test("but list collections is taken", async () => {
    const { outcome, routes } = await opened({ ...refuses("debug"), collections: [] });
    expect([outcome, routes]).toEqual([{ version: undefined }, ["health", "debug", "collections"]]);
  });

  test("but search every collection is taken, whether the one that is tried is there or not", async () => {
    for (const search of [FOUND, ({ name = "" }: TypesenseRequest) => NO_COLLECTION({ route: "search", name })]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer at a time.
      const { outcome, bodies } = await opened({ ...refuses("debug", "collections"), search });
      expect(outcome).toEqual({ version: undefined });
      expect(bodies.at(-1)).toEqual({
        searches: [
          {
            collection: "studio-sign-in-check",
            q: "*",
            limit: 0,
            enable_analytics: false,
            remote_embedding_num_tries: 0,
          },
        ],
      });
    }
  });

  test("but search one collection is taken once that is named", async () => {
    const search = ({ name }: TypesenseRequest) =>
      name === "orders" ? FOUND : NOT_ALLOWED({ route: "search", name: "x" });
    const replies = { ...refuses("debug", "collections"), search };
    expect((await opened(replies, { collection: "orders" })).outcome).toEqual({ version: undefined });
    expect((await opened(replies)).outcome).toEqual({
      kind: "authentication",
      message:
        "The server refused the API key: it is wrong or expired, or it may only search named collections. In that case put one of them in Collection.",
    });
    expect((await opened(replies, { collection: "other" })).outcome).toEqual({
      kind: "authentication",
      message:
        "The server refused the API key: it is wrong or expired, or it may not search the collection in Collection.",
    });
  });

  test("nor anything else is refused, and a server asked without one says that", async () => {
    const replies = refuses("debug", "collections", "search");
    expect((await opened(replies, { hasKey: false })).outcome).toEqual({
      kind: "authentication",
      message: "No API key is set, and the server asks for one.",
    });
  });
});

describe("a server that is not ready, or is none", () => {
  test("is asked for its health first, and for nothing after that", async () => {
    const notReady = refused(503, "", { route: "health" });
    expect(await opened({ health: notReady })).toMatchObject({
      outcome: {
        kind: "database",
        message:
          "This node is not ready: it is starting, or it has lost or fallen behind its cluster. Try again, or connect to another node.",
      },
      routes: ["health"],
    });
  });

  test.each<[string, Replies]>([
    ["no health", { health: NO_ROUTE({ route: "health" }) }],
    ["another health", { health: { status: "available" } }],
    ["no version", { debug: {} }],
    ["a version that is no text", { debug: { version: 30 } }],
    ["an empty version", { debug: { version: "" } }],
  ])("%s", async (_what, replies) => {
    expect((await opened(replies)).outcome).toMatchObject({ kind: "connection" });
  });

  test("any other failure of a step is the open's own", async () => {
    for (const route of ["debug", "collections", "search"] as const) {
      const before = (["debug", "collections"] as const).slice(0, ["debug", "collections", "search"].indexOf(route));
      const broken = refused(500, "broken", { route, name: "x" });
      // oxlint-disable-next-line no-await-in-loop -- one step at a time.
      const { outcome } = await opened({ ...refuses(...before), [route]: broken });
      expect(outcome).toEqual({ kind: "database", message: "broken." });
    }
  });
});
