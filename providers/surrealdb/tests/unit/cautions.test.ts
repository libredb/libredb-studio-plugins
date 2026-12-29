/** The cautions of Test Connection, each where it holds and nowhere else. */
import { afterEach, describe, expect, test } from "bun:test";
import { browsed } from "../helpers/browsed";
import { begin, end, failed, int, list, record, Status, stopServers, text, whole } from "../helpers/fake-server";
import { callContext, impl, refusalOf, rejection, serve } from "../helpers/served";

afterEach(stopServers);

const cautionsOf = async (session: Parameters<typeof impl.close>[0]) => {
  const { cautions } = (await impl.testConnection!.check!(session, callContext())) as {
    cautions: { id: string; text: string }[];
  };
  return cautions.map(({ id }) => id);
};

test.each([
  ["root", ["may-write"]],
  ["root viewer", []],
  ["namespace editor", ["may-write"]],
  ["database viewer", []],
] as const)("the %s of 4.1.5", async (as, ids) => {
  expect(await cautionsOf((await browsed("4.1.5", as)).session)).toEqual([...ids]);
});

test("a server without a read-only transaction says that alone", async () => {
  for (const as of ["root", "database viewer"] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one user after the other.
    expect(await cautionsOf((await browsed("3.3.5", as)).session)).toEqual(["no-read-only-block"]);
  }
});

describe("the others", () => {
  test("a version that was not tested, and no database", async () => {
    const fields = { database: "t", schema: undefined };
    const { session, server } = await serve(() => whole(int(1)), { version: "4.0.9", fields });
    expect(await cautionsOf(session)).toEqual(["version-not-tested", "no-database"]);
    expect(server.received).toEqual([]);
  });

  test("a role in another case is the same role, and a list without the user says nothing", async () => {
    const users = (name: string, role: string) =>
      whole(record({ users: list(record({ name: text(name), roles: list(text(role)) })) }));
    const asked = async (name: string, role: string) =>
      cautionsOf((await serve(() => users(name, role), { readOnly: true })).session);
    expect(await asked("reader", "Viewer")).toEqual([]);
    expect(await asked("reader", "Owner")).toEqual(["may-write"]);
    expect(await asked("other", "Owner")).toEqual([]);
  });

  test("a user who may not read the list is not warned, and a lost connection is an error", async () => {
    const refused = await serve(() => [begin(1), failed(0, "x"), end(1)], { readOnly: true });
    expect(await cautionsOf(refused.session)).toEqual([]);
    const lost = await serve(() => [new Status(14, "Connection dropped")], { readOnly: true });
    expect(refusalOf(await rejection(cautionsOf(lost.session))).kind).toBe("connection");
  });

  test("a token's user is not known, so nothing is said of what it may write", async () => {
    const fields = { signIn: "token", user: undefined, password: "a.b.c" };
    const { session, server } = await serve(() => whole(int(1)), { readOnly: true, fields });
    expect(await cautionsOf(session)).toEqual([]);
    expect(server.received).toEqual([]);
  });
});
