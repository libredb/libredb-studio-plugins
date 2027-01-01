/**
 * The served record against a bridge that answers what ActiveMQ Classic 5.19.13 and 6.4.1 were captured to answer: each
 * call Studio makes of it.
 */
import { describe, expect, test } from "bun:test";
import { BASIC } from "../helpers/credentials";
import { html } from "../helpers/fake-bridge";
import { capturedReplies, VERSIONS } from "../helpers/fixtures";
import { openContext, refusalOf, served } from "../helpers/served";
import { bridge, session } from "../helpers/session";

describe.each([...VERSIONS.activemq])("ActiveMQ Classic %s", (version) => {
  const captured = capturedReplies({ engine: "activemq", version });
  const OPEN = JSON.stringify({
    type: "read",
    mbean: "org.apache.activemq:type=Broker,brokerName=*",
    attribute: ["BrokerName", "BrokerVersion"],
  });
  const opened = () => session("activemq", { captured, replies: { open: captured.get(OPEN) as never }, signIn: true });

  test("is opened with one request", async () => {
    const { serverVersion, record, handle } = await opened();
    expect(serverVersion).toBe(version);
    expect(record).toBeDefined();
    expect(handle).toBeDefined();
  });

  test("shows each kind of message", async () => {
    const { run } = await opened();
    const { rows } = await run("browse kinds");
    const none = [undefined, "not shown by the broker"];
    expect(rows.map(({ type, body_form: form }) => [type, form])).toEqual([
      ["text", "text"],
      ["bytes", "bytes"],
      ["bytes", "bytes as text"],
      ["bytes", "bytes as text"],
      ["map", "map"],
      none,
      none,
      none,
      ["text", "text"],
      ["text", "text"],
      ["text", "text"],
    ]);
    expect(rows[0]).toMatchObject({
      body: '{"order":9007199254740993,"city":"\u0130zmir","note":"line\\nbreak"}',
      priority: 9,
      persistent: true,
      redelivered: false,
      correlation_id: "corr-1",
      jms_type: "order.created",
      group_id: "g1",
    });
    for (const member of ['"big":"9007199254740993"', '"most":"9223372036854775807"', '"price":0.1', '"__proto__":']) {
      expect(rows[0]?.properties).toContain(member);
    }
    expect(String(rows[0]?.expires)).toEndWith("Z");
    expect(rows.at(-1)).toMatchObject({ persistent: false });
  });

  test("says how far it looked", async () => {
    const { run } = await opened();
    const { rows, warnings } = await run("browse numbered where n = 999");
    expect(rows).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("1,000");
    expect((await run("browse numbered limit 3")).warnings[0]).toStartWith("The first 3 of 1,000 messages are shown.");
    expect((await refusalOf(run("browse numbered where n =") as Promise<unknown>)).kind).toBe("query");
  });

  test("has its lists, its tree and its overview", async () => {
    const { run, source, tree, overview } = await opened();
    const { rows } = await run("queues");
    expect(rows.find(({ name }) => name === "numbered")).toMatchObject({ messages: 1_000, paused: false });
    expect((await run("topics")).warnings[0]).toContain("of the broker's own advisories are left out.");
    const subscription = { client_id: "auditor", name: "audit", topic: "prices", selector: "n > 1", active: false };
    expect((await run("subscriptions")).rows).toMatchObject([subscription]);
    expect((await run("consumers held")).rows).toMatchObject([{ queue: "held", client_id: "holder" }]);
    expect((await run("connections")).rows).toContainEqual(expect.objectContaining({ client_id: "holder" }));
    expect(await source("topic", "prices")).toMatchObject({ name: "prices", subscriptions: [subscription] });
    expect(await source("subscription", "auditor/audit")).toMatchObject(subscription);
    const { counts } = (await tree({ action: "count" })) as { counts: Record<string, { count: number }> };
    expect(counts).toMatchObject({ queue: { count: rows.length }, subscription: { count: 1 } });
    expect((await overview()).metrics).toHaveLength(9);
  });
});

test("an address list that turns Studio away says where it stands, and the same password is sent again", async () => {
  const server = await bridge({ page: html(403) });
  const open = () => refusalOf(served().open(openContext(server.port, { engine: "activemq" })));
  expect((await open()).message).toContain("InetAccessHandler in conf/jetty/jetty-security.xml");
  await open();
  expect(server.requests).toHaveLength(2);
  expect(server.requests[1]?.headers.authorization).toBe(`Basic ${BASIC}`);
});
