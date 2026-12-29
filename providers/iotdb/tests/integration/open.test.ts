/** The open of a connection in either model, its health and its end, over the record as the host reaches it. */
import { afterEach, describe, expect, test } from "bun:test";
import { NO_EGRESS_SERVICE } from "../../src/egress";
import { type FakeAnswer, type FakeIotdb, type FakeOptions, fakeIotdb, texts } from "../helpers/fake-iotdb";
import { callContext, type Opening, openContext, refusalOf, served } from "../helpers/served";

const provider = served();
const servers: FakeIotdb[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function open(options: FakeOptions = {}, opening?: Opening) {
  const server = await fakeIotdb(options);
  servers.push(server);
  return { server, opening: provider.open(openContext(server.port, opening)) };
}
const until = async (holds: () => boolean): Promise<void> => {
  while (!holds()) await Bun.sleep(1);
};
const DATABASES = texts(["Database"], [["information_schema"], ["plant"]]);
const databases = (sql: string): FakeAnswer | undefined => (sql === "SHOW DATABASES" ? DATABASES : undefined);

describe("an open", () => {
  test("asks for the version and leaves no session behind", async () => {
    const { server, opening } = await open();
    await opening;
    expect(server.statements()).toEqual(["SHOW VERSION"]);
    await until(() => server.open() === 0);
    expect(server.sessions[0]!.calls.at(-1)).toBe("closeSession");
  });

  test("asks an older server for the unit of its times, which its sign-in does not state", async () => {
    const { server, opening } = await open({ precision: null, version: "1.3.7" });
    await opening;
    expect(server.statements()).toEqual(["SHOW VERSION", "SHOW VARIABLES"]);
  });

  test("of the table model is refused by a server that has the tree model alone", async () => {
    const { server, opening } = await open({ precision: null, version: "1.3.7" }, { engine: "iotdbtable" });
    expect(await refusalOf(opening)).toEqual({
      kind: "config",
      message: "This server is IoTDB 1.3.7, which has no table model. Use the connection type Apache IoTDB.",
    });
    await until(() => server.open() === 0);
  });

  test("of the table model refuses a database that is not there, whatever case it is written in", async () => {
    const refused = await open({ answer: databases }, { engine: "iotdbtable", connection: { database: "other" } });
    expect(await refusalOf(refused.opening)).toEqual({
      kind: "config",
      message: "The database other does not exist, or this user may not see it.",
    });
    const { opening } = await open({ answer: databases }, { engine: "iotdbtable", connection: { database: "Plant" } });
    await opening;
  });

  test("without the egress service dials nothing", async () => {
    const { server, opening } = await open({}, { egress: null });
    expect(await refusalOf(opening)).toEqual({ kind: "config", message: NO_EGRESS_SERVICE });
    expect(server.sessions).toEqual([]);
  });

  test("ends with its time, or with the signal of the call, and leaves no socket", async () => {
    const late = await open({ answer: () => "silent" }, { deadlineMs: 60 });
    expect(await refusalOf(late.opening)).toEqual({
      kind: "timeout",
      message: "The server did not answer within the time of the call.",
    });
    const controller = new AbortController();
    const ended = await open({ answer: () => "silent" }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    expect(await refusalOf(ended.opening)).toMatchObject({ kind: "cancelled" });
    await until(() => servers.every((server) => server.open() === 0));
  });

  test("that cannot learn the unit of the times is refused, since every time would be guessed", async () => {
    for (const rows of [[], [["TimestampPrecision", "fortnight"]]]) {
      const answer = (sql: string) => (sql === "SHOW VARIABLES" ? texts(["Variable", "Value"], rows) : undefined);
      const { opening } = await open({ precision: null, answer });
      expect((await refusalOf(opening)).message).toContain("a unit of its times this package does not know");
    }
  });
});

test("the health names the server, and is measured on a session of its own", async () => {
  const { server, opening } = await open();
  const { handle } = await opening;
  const health = await provider.health(handle, callContext());
  expect(health).toMatchObject({ description: "Apache IoTDB 2.0.12 (0123abc)" });
  expect(health.roundTripMs).toBeNumber();
  expect(server.sessions).toHaveLength(2);
  await until(() => server.open() === 0);
});

test("a close ends what is still being asked, and leaves no socket", async () => {
  let isSilent = false;
  const { server, opening } = await open({ answer: () => (isSilent ? "silent" : undefined) });
  const { handle } = await opening;
  isSilent = true;
  const health = refusalOf(provider.health(handle, callContext()));
  await until(() => server.statements().length === 2);
  await provider.close(handle, callContext());
  expect(await health).toEqual({ kind: "connection", message: "This connection was closed." });
  await until(() => server.open() === 0);
});

test("Test Connection warns of the password every server is delivered with, and of a version not tested", async () => {
  const checked = async (version: string, connection: Opening["connection"]) => {
    const { opening } = await open({ version, signIn: () => ({ code: 200, message: "" }) }, { connection });
    const { handle } = await opening;
    return (await provider.testConnection!.check!(handle, callContext())).cautions?.map(({ id }) => id);
  };
  expect(await checked("2.0.12", { user: "root", password: "root" })).toEqual(["default-password"]);
  expect(await checked("2.0.12", {})).toEqual([]);
  expect(await checked("2.3.0", {})).toEqual(["version-not-tested"]);
});
