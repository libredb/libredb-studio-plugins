/** The open: the version it reads, the sign-in it proves, and what it refuses. */
import { afterEach, describe, expect, test } from "bun:test";
import { versionOf } from "../../src/opening";
import { int, startServer, Status, stopServers, whole } from "../helpers/fake-server";
import { bare, callContext, connectionTo, impl, openContext, openOn, refusalOf, rejection } from "../helpers/served";

afterEach(stopServers);

describe("a version", () => {
  test.each([
    ["surrealdb-3.3.5", "3.3.5", false],
    ["surrealdb-4.0.0", "4.0.0", true],
    ["surrealdb-4.2.0-beta.1+20261224.abc", "4.2.0-beta.1+20261224.abc", true],
    ["surrealdb-10.0.0", "10.0.0", true],
  ])("%s", (stated, text, readOnlyBlock) => {
    expect(versionOf(stated)).toEqual({ text, readOnlyBlock });
  });

  test.each([
    "",
    "4.1.5",
    "surrealdb-4.1",
    "surrealdb-4.1.5 x",
    "surrealdb-4.1.5-",
    "other-4.1.5",
    "surrealdb-99999.1.1",
  ])("%j is none of SurrealDB", (stated) => {
    expect(() => versionOf(stated)).toThrow("not one of SurrealDB");
  });
});

test("an open asks the version, and then for one read with the sign-in and no place", async () => {
  const server = await startServer();
  const { serverVersion, engineUser } = await impl.open(openContext(connectionTo(server.port)));
  expect({ serverVersion, engineUser }).toEqual({ serverVersion: "4.1.5", engineUser: "reader" });
  const metadata = { authorization: expect.stringMatching(/^Basic /) };
  expect(server.received).toEqual([
    { call: "GetCapabilities", text: "", metadata },
    { call: "Query", text: "RETURN 1", metadata },
  ]);
});

test("a token signs in as nobody by name", async () => {
  const server = await startServer();
  const fields = { signIn: "token", user: undefined, password: "a.b.c", database: undefined, schema: undefined };
  const answer = await impl.open(openContext(connectionTo(server.port, fields)));
  expect(answer).not.toHaveProperty("engineUser");
  expect(server.received[1]?.metadata).toEqual({ authorization: "Bearer a.b.c" });
});

test.each([
  ["of another service", new Status(12, "x"), "The package needs SurrealDB 3.3 or later"],
  ["of something else", "nats-2.10", "not one of SurrealDB"],
  ["that withholds its version", "", "The server does not state its version"],
])("a server %s is refused", async (_, version, words) => {
  const { port } = await startServer({ version });
  expect(refusalOf(await rejection(openOn(port)))).toMatchObject({
    kind: "connection",
    message: expect.stringContaining(words),
  });
});

test("a refused sign-in is an error of the open, and the channel is closed", async () => {
  const { port } = await startServer({ query: () => [new Status(16, "x")] });
  expect(refusalOf(await rejection(openOn(port))).kind).toBe("authentication");
});

test("an open ends with its call", async () => {
  const { port } = await startServer({ query: () => ["hold"] });
  const context = openContext(connectionTo(port), { deadline: Date.now() + 100 });
  expect(refusalOf(await rejection(impl.open(context))).kind).toBe("timeout");
});

test("health is one read, timed", async () => {
  const server = await startServer({ query: () => [30, ...whole(int(1))] });
  const session = await openOn(server.port);
  const health = await impl.health(session, callContext());
  expect(health).toMatchObject({ description: "SurrealDB 4.1.5", slowQueries: [], activeSessions: [] });
  expect(health.roundTripMs).toBeGreaterThanOrEqual(25);
});

test("a closed session sends nothing", async () => {
  const server = await startServer();
  const { handle } = await bare.open(openContext(connectionTo(server.port)));
  await bare.close(handle, callContext());
  server.received.length = 0;
  expect(refusalOf(await rejection(bare.health(handle, callContext()))).message).toContain(
    "This connection was closed",
  );
  expect(server.received).toEqual([]);
});
