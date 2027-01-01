/** What Test Connection adds to a connection that works. */
import { describe, expect, test } from "bun:test";
import { list, missing, notAuthorized, ok, OPENED, refused, type Reply } from "../helpers/fake-bridge";
import { refusalOf } from "../helpers/served";
import { session } from "../helpers/session";

const artemisOf = (Version: string) => ok({ 'org.apache.activemq.artemis:broker="a"': { Version } });
const classicOf = (BrokerVersion: string) => ok({ "org.apache.activemq:type=Broker,brokerName=a": { BrokerVersion } });

async function cautions(engine: "artemis" | "activemq", open: Reply, queues: Reply) {
  const { check, server } = await session(engine, { replies: { open, queues } });
  const { cautions: found } = (await check()) as { cautions: { id: string; text: string }[] };
  expect(server.asked()).toEqual(["queues"]);
  return found;
}

describe("a version", () => {
  test.each(["2.44.0", "2.58.0", "2.100.0"])("%s of Artemis is one of those that were tried", async (version) => {
    expect(await cautions("artemis", artemisOf(version), list([]))).toEqual([]);
  });
  test.each(["5.19.13", "6.0.0", "6.4.1"])(
    "%s of ActiveMQ Classic is one of those that were tried",
    async (version) => {
      expect(await cautions("activemq", classicOf(version), missing)).toEqual([]);
    },
  );
  test.each(["2.43.0", "2.4.0", "3.0.0", "7.13.0"])("%s of Artemis is none", async (version) => {
    expect(await cautions("artemis", artemisOf(version), list([]))).toEqual([
      {
        id: "version-not-tested",
        text: `This broker is Apache Artemis ${version}. The provider was tried with 2.44.0 and 2.58.0.`,
      },
    ]);
  });
  test.each(["5.18.3", "7.0.0"])("%s of ActiveMQ Classic is none", async (version) => {
    const [caution] = await cautions("activemq", classicOf(version), missing);
    expect(caution?.text).toBe(
      `This broker is Apache ActiveMQ Classic ${version}. The provider was tried with 5.19.13 and 6.4.1.`,
    );
  });
});

test("a backup of Artemis that waits says that it shows no queue", async () => {
  const waiting = { 'org.apache.activemq.artemis:broker="a"': { Version: "2.58.0", Active: false } };
  expect(await cautions("artemis", ok(waiting), list([]))).toEqual([
    { id: "passive", text: "This broker is a backup that is not active, so it shows no queue." },
  ]);
});

test("a user who may not list the queues is told that the tree stays empty", async () => {
  expect(await cautions("artemis", OPENED.artemis, notAuthorized)).toEqual([
    { id: "tree-refused", text: "This user may open the broker and may not list its queues, so the tree stays empty." },
  ]);
});

test("another failure is one", async () => {
  const { check } = await session("artemis", { replies: { queues: refused(500, "x", "no luck") } });
  expect((await refusalOf(check())).message).toContain("no luck");
});
