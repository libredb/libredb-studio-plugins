import { describe, expect, test } from "bun:test";
import { versionRefusal } from "../../src/opening";
import { openContext, refusalOf, served } from "../helpers/served";
import { MARKED, type TakeOver } from "../helpers/hbase-server";
import { session, startServer } from "../helpers/session";
import { until } from "../helpers/until";

describe("the version of the REST server", () => {
  test.each([
    "2.5.9",
    "2.5.16",
    "2.6.0",
    "2.6.3.7.3.3.0-56",
    "2.6.4-amzn-2",
    "3.0.0",
    "3.0.1",
    "3.1.0-beta-1",
    "4.0.0-alpha-1",
  ])("%s is taken", (version) => expect(versionRefusal(version)).toBeUndefined());
  test.each(["2.5.8", "2.4.17.7.3.1.0-197", "2.4.11", "1.7.2", "3.0.0-beta-1", "3.0.0-alpha-4"])(
    "%s is older than the first that takes a row in base64url",
    (version) =>
      expect(versionRefusal(version)).toContain("The REST server is older than HBase 2.5.9, the first that takes"),
  );
  test.each(["", "unknown", "2.6", "v2.6.7"])("%j is none", (version) => {
    expect(versionRefusal(version)).toContain("does not say its version");
  });
});

const opened = async (take: TakeOver) => {
  const server = await startServer();
  server.take = take;
  return refusalOf(served().open(openContext(server.port)));
};
const at =
  (path: string, answer: object): TakeOver =>
  (request) =>
    request.path === path ? answer : undefined;

test("an open asks for the two versions and tells the cluster's", async () => {
  const { serverVersion, server } = await session();
  expect(serverVersion).toBe("2.6.7");
  expect(server.asked()).toEqual(["GET /version", "GET /version/cluster"]);
});

test("another server, an old one and one without a cluster are told", async () => {
  const other = "This is not the REST server of HBase.";
  expect(await opened(at("/version", { body: { Version: "2.6.7" } }))).toMatchObject({
    kind: "connection",
    message: expect.stringContaining(other),
  });
  expect((await opened(at("/version", { status: 404, body: MARKED }))).message).toContain(other);
  expect((await opened(at("/version", { body: "<html>" }))).message).toContain("not one of HBase");
  expect((await opened(at("/version", { body: { Version: "2.5.8", REST: "0.0.3" } }))).message).toContain("older than");
  const behind = await opened(at("/version/cluster", { status: 503, body: MARKED }));
  expect(behind.message).toBe("The REST server answers, but not the HBase behind it.");
  expect((await opened(at("/version", { status: 401, body: MARKED }))).kind).toBe("authentication");
  expect((await opened(at("/version/cluster", { status: 403, body: MARKED }))).kind).toBe("permission");
});

test("an open that fails leaves no connection behind", async () => {
  const server = await startServer();
  server.take = at("/version/cluster", { status: 503, body: MARKED });
  await refusalOf(served().open(openContext(server.port)));
  expect(server.sockets.dialled).toBeGreaterThan(0);
  await until(() => server.sockets.open === 0, 1_000);
});
