/** What an open asks, what it is refused with, and what a session answers of its health. */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { REFUSED_LOOPBACK_PORT } from "@libredb/provider-sdk/testing";
import { NO_EGRESS_SERVICE } from "../../src/egress";
import { PASSWORD, USER } from "../helpers/credentials";
import { type FakeServer, fakeServer, type Handler, notPermitted, userOf } from "../helpers/fake-server";
import { callContext, type Opening, openContext, refusalOf, run, served } from "../helpers/served";

const NOT_HARPER = {
  kind: "connection",
  message: "The answer is not one of Harper's operations API. Check Host and Port.",
};
const READ_ONLY: Opening = { policy: { refuseWrites: true } };
const provider = served();
let server: FakeServer;
beforeAll(async () => {
  server = await fakeServer();
});
beforeEach(() => {
  server.requests.length = 0;
  server.operations.clear();
});
afterAll(() => server.close());

/** What an open is refused with where the server answers so who the user is. */
function openedWith(answer: Handler, opening: Opening = {}) {
  server.operations.set("user_info", answer);
  return refusalOf(provider.open(openContext(server.port, opening)));
}
const asked = () => server.requests.map(({ operation, impersonate }) => operation + (impersonate ? " lowered" : ""));

/** The description of the health of a session that was opened so. */
async function health(opening: Opening = {}): Promise<string | undefined> {
  const { handle } = await provider.open(openContext(server.port, opening));
  const { description, roundTripMs } = await provider.health(handle, callContext());
  expect(roundTripMs).toBeNumber();
  await provider.close(handle, callContext());
  return description;
}

test("an open asks who the user is and for the version, and health runs a SELECT", async () => {
  expect(await health()).toBe("Harper 5.4.6");
  expect(asked()).toEqual(["user_info", "registration_info", "sql"]);
  expect(server.sent()).toEqual(["SELECT 1"]);
});

test("health fails where the server does", async () => {
  const { handle } = await provider.open(openContext(server.port));
  server.operations.set("sql", { status: 500, body: { error: "no disk" } });
  expect(await refusalOf(provider.health(handle, callContext()))).toEqual({ kind: "database", message: "no disk." });
  server.operations.set("sql", { body: { message: "ok" } });
  expect((await refusalOf(provider.health(handle, callContext()))).message).toContain("no table of rows");
  await provider.close(handle, callContext());
});

describe("the version", () => {
  test("is unknown where the user may not ask, or it is written as none", async () => {
    for (const answer of [notPermitted("registration_info"), { body: { version: "<b>5</b>" } }, { body: [] }]) {
      server.operations.set("registration_info", answer);
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      expect(await health()).toBe("Harper unknown");
    }
  });

  test("before 5 is refused, and one behind it is not", async () => {
    server.operations.set("registration_info", { body: { version: "4.7.42" } });
    expect(await refusalOf(provider.open(openContext(server.port)))).toEqual({
      kind: "config",
      message: "This server is Harper 4.7.42. This package is for Harper 5.",
    });
    server.operations.set("registration_info", { body: { version: "10.0.1-beta.2" } });
    expect(await health()).toBe("Harper 10.0.1-beta.2");
  });

  test("before 5.4, or unknown, keeps back a condition with a quote inside a text", async () => {
    const statement = "SELECT * FROM shop.dog WHERE name = 'O''Brien'";
    for (const [version, isSent] of [
      ["5.3.7", false],
      ["5.2", false],
      [undefined, false],
      ["5.4.0", true],
      ["5.10.1", true],
      ["6.0.0", true],
    ] as const) {
      server.operations.set("registration_info", version ? { body: { version } } : notPermitted("registration_info"));
      server.operations.set("sql", { body: [] });
      server.requests.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      const { handle } = await provider.open(openContext(server.port));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const ran = await run(provider, handle, statement).then(
        () => true,
        () => false,
      );
      expect([version, ran, server.sent()]).toEqual([version, isSent, isSent ? [statement] : []]);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await provider.close(handle, callContext());
    }
  });
});

describe("a read-only connection", () => {
  test("of a super user goes on only where the server lowers the rights of a request", async () => {
    expect(await health(READ_ONLY)).toBe("Harper 5.4.6");
    expect(asked()).toEqual(["user_info", "registration_info", "user_info lowered", "sql"]);
    const ignored = await openedWith(userOf({ super_user: true }), READ_ONLY);
    expect(ignored.kind).toBe("config");
    expect(ignored.message).toStartWith("This server does not lower the rights of a request");
    expect((await openedWith(userOf({ super_user: true }), { policy: { readOnly: true } })).kind).toBe("config");
  });

  test("of another user, or of one that may not ask who it is, asks for no more", async () => {
    for (const answer of [userOf({ super_user: false }), notPermitted("user_info")]) {
      server.operations.set("user_info", answer);
      server.requests.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      await health(READ_ONLY);
      expect(asked()).toEqual(["user_info", "registration_info", "sql"]);
    }
  });
});

test.each([
  ["ten seconds at most, however long its call may take", 60_000, 9_950],
  ["the time of its call for all of its requests", 9_000, 8_950],
])("an open takes %s", async (_, deadlineMs, first) => {
  const now = Date.now.bind(Date);
  let passed = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => now() + passed);
  // The clock and not the test waits: with a time of its own the second request would outlast the test.
  server.operations.set("user_info", () => {
    passed = first;
    return userOf({});
  });
  server.operations.set("registration_info", () => undefined);
  try {
    const { kind, message } = await refusalOf(provider.open(openContext(server.port, { deadlineMs })));
    expect([kind, message]).toEqual(["timeout", "The server did not answer within 1 second."]);
  } finally {
    clock.mockRestore();
  }
});

describe("an open is refused", () => {
  test("where the user or the password is another one", async () => {
    for (const wrong of [
      { user: "nobody", password: PASSWORD },
      { user: USER, password: "wrong" },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one sign-in after the other.
      expect(await refusalOf(provider.open(openContext(server.port, { connection: wrong })))).toEqual({
        kind: "authentication",
        message: "The server refused the user or the password.",
      });
    }
  });

  test("where the server refuses the sign-in", async () => {
    expect(await openedWith({ status: 401, body: { error: "Login failed" } })).toEqual({
      kind: "authentication",
      message: "The server refused the user or the password.",
    });
  });

  test("by a server that is not Harper", async () => {
    for (const answer of [
      { body: "<html>" },
      { body: {} },
      { body: [] },
      { body: { username: "ada" } },
      { body: { username: "ada", role: { permission: {} } } },
      { body: { username: "ada", active: true, role: {} } },
      { status: 401, body: "" },
      { status: 502, body: "bad gateway" },
      { status: 404, body: { message: "Not Found" } },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one server, one answer after the other.
      expect(await openedWith(answer)).toEqual(NOT_HARPER);
    }
  });

  test("where nobody listens", async () => {
    const { kind, message } = await refusalOf(provider.open(openContext(REFUSED_LOOPBACK_PORT)));
    expect(kind).toBe("connection");
    expect(message).toEndWith("Check Host, Port and the network path.");
  });

  test("by a server that changes to another protocol, and by a name that is not looked up in time", async () => {
    const changed = await openedWith({ status: 101 });
    expect(changed.kind).toBe("connection");
    expect(changed.message).toBe(
      "The server switched the connection to another protocol, and this transport reads HTTP only, so the response was not read. Check Host, Port and the network path.",
    );
    const silent = { lookup: () => (() => undefined) as never };
    const nowhere = openContext(9925, { connection: { host: "localhost" }, egress: silent, deadlineMs: 50 });
    const { kind, message } = await refusalOf(provider.open(nowhere));
    expect([kind, message]).toEqual([
      "connection",
      "No answer from localhost:9925. Check Host, Port and the network path.",
    ]);
  });

  test("and leaves no connection open", async () => {
    await openedWith({ body: {} });
    // An idle connection is kept for four seconds, and timers of one process end in the order of their times.
    const kept = new AbortController();
    const timer = setTimeout(() => kept.abort(), 3_500);
    // oxlint-disable-next-line no-await-in-loop -- each look follows the one before it.
    while (server.sockets.open > 0 && !kept.signal.aborted) await new Promise((later) => setTimeout(later, 2));
    clearTimeout(timer);
    expect(kept.signal.aborted).toBeFalse();
  });

  test("by a redirect, which is not followed", async () => {
    const other = await fakeServer();
    const { message } = await openedWith({ status: 301, headers: { location: `http://127.0.0.1:${other.port}/` } });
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
      const { message } = await openedWith({ status: 500, body: { error: `the password ${secret} is wrong` } });
      expect(message).not.toContain(secret);
    }
  });
});
