/** What an open asks, what it is refused with, and what a session answers of its health. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { NO_EGRESS_SERVICE } from "../../src/egress";
import { PASSWORD } from "../helpers/credentials";
import { type FakeServer, fakeServer, type Handler, table, VERSION } from "../helpers/fake-server";
import { callContext, openContext, refusalOf, served } from "../helpers/served";

const provider = served();
let server: FakeServer;
beforeAll(async () => {
  server = await fakeServer();
});
beforeEach(() => {
  server.requests.length = 0;
  server.routes.clear();
});
afterAll(() => server.close());

/** What an open is refused with where the server answers it so. */
function openedWith(answer: Handler) {
  server.routes.set("/db/query", answer);
  return refusalOf(provider.open(openContext(server.port)));
}

test("an open is one read, and health is another, told with the version of rqlite", async () => {
  const { handle } = await provider.open(openContext(server.port));
  expect(server.sent()).toEqual([]);
  expect(server.requests).toHaveLength(1);
  const health = await provider.health(handle, callContext());
  expect(health).toMatchObject({ description: "rqlite 10.11.1", roundTripMs: expect.any(Number) });
  expect(server.sent()).toEqual(["SELECT 1"]);
  server.routes.set("/db/query", { status: 503, body: "leader not found\n" });
  expect(await refusalOf(provider.health(handle, callContext()))).toEqual({
    kind: "connection",
    message: "The cluster has no leader, so rqlite answers no statement. Nothing was run.",
  });
  await provider.close(handle, callContext());
});

test("a node is given no longer than the open, a call or the connection's statement timeout", async () => {
  const given = () => Number.parseInt(server.requests.at(-1)?.params.timeout ?? "", 10);
  const { handle } = await provider.open(openContext(server.port, { deadlineMs: 60_000 }));
  expect(given()).toBe(10_000);
  await provider.health(handle, callContext({ deadlineMs: 60_000 }));
  expect(given()).toBe(30_000);
  await provider.close(handle, callContext());
  const short = await provider.open(openContext(server.port, { statementTimeoutMs: 700 }));
  await provider.health(short.handle, callContext());
  expect(given()).toBe(700);
  await provider.close(short.handle, callContext());
});

test("a version of another form is not repeated", async () => {
  server.routes.set("/db/query", {
    headers: { "x-rqlite-version": "<b>10</b>" },
    body: { results: [table(["version text"], [["3.55.0"]])] },
  });
  const { handle } = await provider.open(openContext(server.port));
  server.routes.clear();
  expect((await provider.health(handle, callContext())).description).toBe("rqlite of an unknown version");
  await provider.close(handle, callContext());
});

describe("an open is refused", () => {
  test("where the user may not query, and where none was given", async () => {
    expect(await openedWith({ status: 401 })).toEqual({
      kind: "authentication",
      message: "The server refused the user name, the password, or the permission query, which every read needs.",
    });
    const nobody = openContext(server.port, { connection: { user: "", password: "" } });
    expect(await refusalOf(provider.open(nobody))).toEqual({
      kind: "authentication",
      message: "The server asks for a user name and a password.",
    });
  });

  test("by a server that is not rqlite", async () => {
    const message = "The answer is not one of rqlite. Check Host and Port.";
    for (const answer of [
      { headers: {}, body: { results: [table(["version text"], [["3.55.0"]])] } },
      { headers: {}, body: "<html>" },
      { status: 401, headers: {} },
      { status: 502, headers: {}, body: "bad gateway" },
      { headers: VERSION, body: "no JSON" },
      { headers: VERSION, body: { results: [] } },
      { headers: VERSION, body: { results: [table(["version text"])] } },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one server, one answer after the other.
      expect(await openedWith(answer)).toEqual({ kind: "connection", message });
    }
  });

  test("by a port that speaks TLS, and where nobody listens", async () => {
    const tls = { status: 400, headers: {}, body: "Client sent an HTTP request to an HTTPS server.\n" };
    expect((await openedWith(tls)).message).toBe("The port speaks TLS. Choose an SSL mode under SSL / TLS.");
    const { kind, message } = await refusalOf(provider.open(openContext(REFUSED_LOOPBACK_PORT)));
    expect(kind).toBe("connection");
    expect(message).toEndWith("Check Host, Port and the network path.");
  });

  test("by a server that changes to another protocol, and by a name that is not looked up in time", async () => {
    const changed = await openedWith({ status: 101 });
    expect(changed.kind).toBe("connection");
    expect(changed.message).not.toContain("HTTP 101");
    const silent = { lookup: () => (() => undefined) as never };
    const nowhere = openContext(4001, { connection: { host: "localhost" }, egress: silent, deadlineMs: 50 });
    const { kind, message } = await refusalOf(provider.open(nowhere));
    expect([kind, message]).toEqual([
      "connection",
      "No answer from localhost:4001. Check Host, Port and the network path.",
    ]);
  });

  test("and leaves no connection open", async () => {
    await openedWith({ body: { results: [] } });
    const refused = performance.now();
    // oxlint-disable-next-line no-await-in-loop -- each look follows the one before it.
    while (server.sockets.open > 0) await new Promise((later) => setTimeout(later, 2));
    // An idle connection is kept for some seconds.
    expect(performance.now() - refused).toBeLessThan(500);
  });

  test("by a redirect, which is not followed", async () => {
    const other = await fakeServer();
    const location = `http://127.0.0.1:${other.port}/db/query`;
    const { message } = await openedWith({ status: 301, headers: { ...VERSION, location } });
    expect(message).toContain("a redirect, which is not followed");
    expect(other.sockets.dialled).toBe(0);
    await other.close();
  });

  test("without Studio's egress service, before anything is dialled", async () => {
    const { dialled } = server.sockets;
    const refused = await refusalOf(provider.open(openContext(server.port, { egress: null })));
    expect(refused).toEqual({ kind: "config", message: NO_EGRESS_SERVICE });
    expect(server.sockets.dialled).toBe(dialled);
  });

  test("with words that hold no form of the password", async () => {
    for (const secret of [PASSWORD, encodeURIComponent(PASSWORD), btoa(PASSWORD)]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const { message } = await openedWith({ status: 500, body: `the password ${secret} is wrong` });
      expect(message).not.toContain(secret);
    }
  });
});
