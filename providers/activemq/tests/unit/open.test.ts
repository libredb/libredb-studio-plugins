/** The opening: what it asks, what it takes for the broker, and every way it meets another address. */
import { describe, expect, test } from "bun:test";
import { openedArtemis, openedClassic } from "../../src/open";
import { missing, html, ok, OPENED, type Page, refused, type Replies } from "../helpers/fake-bridge";
import { callContext, openContext, refusalOf, served } from "../helpers/served";
import { bridge, session } from "../helpers/session";

const artemisOf = (name: string, Version: unknown = "2.58.0") => ({ [name]: { Version } });
const classicOf = (name: string, BrokerVersion: unknown = "6.4.1") => ({ [name]: { BrokerVersion } });

test.each(['org.apache.activemq.artemis:broker="0.0.0.0"', 'org.apache.activemq.artemis:broker="a\\"b\\\\\\*,\u0130"'])(
  "Artemis is %s",
  (broker) => {
    expect(openedArtemis(artemisOf(broker))).toEqual({ broker, version: "2.58.0", isPassive: false });
  },
);

test.each(["type=Broker,brokerName=my broker", "brokerName=my broker,type=Broker"])(
  "ActiveMQ Classic is %s, in either order",
  (parts) => {
    expect(openedClassic(classicOf(`org.apache.activemq:${parts}`))).toEqual({
      broker: "org.apache.activemq:type=Broker,brokerName=my broker",
      version: "6.4.1",
      isPassive: false,
    });
  },
);

test.each([
  'org.apache.activemq.artemis:broker="a",type=x',
  'org.apache.activemq.artemis:broker="a"b"',
  "org.apache.activemq.artemis:broker=a",
  'org.apache.activemq.artemis:broker="a*"',
  'org.apache.activemq.artemis:broker="a\\x"',
  'other:broker="a"',
])("%s is no name of an Artemis broker", (name) => {
  expect(() => openedArtemis(artemisOf(name))).toThrow("not one of the broker's bridge");
});

test.each([
  "type=Broker",
  "type=Broker,brokerName=",
  "type=Broker,brokerName=*",
  "type=Broker,brokerName=a,destinationType=Queue",
  "type=Broker,brokerName=a\nb",
  "type=Queue,brokerName=a",
  `type=Broker,brokerName=${"x".repeat(256)}`,
])("%j is no name of a broker of ActiveMQ Classic", (parts) => {
  expect(() => openedClassic(classicOf(`org.apache.activemq:${parts}`))).toThrow("not one of the broker's bridge");
});

test("several brokers are none, and no broker either", () => {
  const two = {
    ...artemisOf('org.apache.activemq.artemis:broker="a"'),
    ...artemisOf('org.apache.activemq.artemis:broker="b"'),
  };
  expect(() => openedArtemis(two)).toThrow("This address serves several brokers, and a connection takes one.");
  for (const none of [{}, [], "x", null]) expect(() => openedArtemis(none)).toThrow("not one of the broker's bridge");
});

test("a version has the form of one", () => {
  const name = 'org.apache.activemq.artemis:broker="a"';
  for (const version of ["2.58.0", "2.58.0.redhat-00001", "7.0", "2.60.0-SNAPSHOT"]) {
    expect(openedArtemis(artemisOf(name, version)).version).toBe(version);
  }
  for (const version of [undefined, 2, "", "two", "2", `2.1${"x".repeat(61)}`, "2.1\n", "2.1<b>"]) {
    expect(() => openedArtemis({ [name]: { Version: version } })).toThrow("not one of the broker's bridge");
  }
});

describe("a connection", () => {
  test("asks once, signed in and with the origin", async () => {
    const server = await bridge({ replies: { open: OPENED.artemis }, signIn: true });
    const { serverVersion, handle } = await served().open(openContext(server.port));
    expect(serverVersion).toBe("2.58.0");
    expect(handle).toBeDefined();
    expect(server.asked()).toEqual(["open"]);
    expect(server.requests[0]?.headers).toMatchObject({
      origin: "http://localhost:8161",
      "content-type": "application/json",
    });
    expect(server.requests[0]?.url).toBe("/console/jolokia/");
  });

  test("health is the same question", async () => {
    const { server, record, handle } = await session("activemq");
    const health = await record.health(handle, callContext());
    expect(health).toMatchObject({ description: "Apache ActiveMQ Classic 6.4.1" });
    expect(health.roundTripMs).toBeGreaterThanOrEqual(0);
    expect(server.asked()).toEqual(["open"]);
  });
});

interface Case {
  readonly kind: string;
  readonly message: string;
  readonly page?: Page;
  readonly open?: Replies[string];
}

async function refusal(engine: "artemis" | "activemq", { page, open = ok({}) }: Partial<Case>, origin?: string) {
  const server = await bridge({ ...(page === undefined ? {} : { page }), replies: { open } });
  const connection = { user: `reader-${Math.random()}`, ...(origin === undefined ? {} : { origin }) };
  const answered = await refusalOf(served().open(openContext(server.port, { engine, connection })));
  expect(server.asked()).toEqual(["open"]);
  return answered;
}

const NO_BRIDGE = (path: string, name: string, other: string) =>
  `No bridge answers under ${path}, where ${name} has it. Check Host and Port, and whether this is ${other}. Behind a gateway, Bridge path is the whole path.`;

describe("an address that is not the broker's says what to change", () => {
  const artemis = NO_BRIDGE("/console/jolokia", "Apache Artemis", "Apache ActiveMQ Classic");
  test.each<[string, Case]>([
    ["no such path", { page: html(404), kind: "connection", message: artemis }],
    ["a page of a console", { page: { ...html(200) }, kind: "connection", message: artemis }],
    ["a redirect", { page: { status: 303, headers: { location: "/console" } }, kind: "connection", message: artemis }],
    [
      "a wrong password",
      {
        page: { status: 403, headers: {} },
        kind: "authentication",
        message:
          "The broker refused the user or the password, or this user's role is not one of those its console takes (HAWTIO_ROLES in etc/artemis.profile).",
      },
    ],
    [
      "a gateway that refuses",
      {
        page: html(403),
        kind: "connection",
        message:
          "The address answers with the status 403 and a page that is not the broker's own. Check Host, Port and what stands in front of the broker.",
      },
    ],
    [
      "an address that is let in again later",
      {
        page: { status: 429, headers: { "retry-after": "2" } },
        kind: "database",
        message:
          "The broker takes no sign-in from Studio's address for 2 seconds, after several wrong passwords. Try again then.",
      },
    ],
    [
      "a gateway with nothing behind it",
      {
        page: html(502),
        kind: "connection",
        message: "The address answers with the status 502. Check Host and Port, and whether the broker is up.",
      },
    ],
    [
      "an answer that is none of a bridge",
      { page: { body: "nothing" }, kind: "connection", message: "The answer is not one of the broker's bridge." },
    ],
    [
      "another product",
      {
        open: missing,
        kind: "connection",
        message:
          "This is the bridge of another product: Apache Artemis is not here. Choose Apache ActiveMQ Classic for it, or check Port.",
      },
    ],
    [
      "an origin the broker does not take",
      {
        open: refused(
          403,
          "java.lang.Exception",
          "java.lang.Exception : Origin http://localhost:8161 is not allowed to call this agent",
        ),
        kind: "connection",
        message:
          "The broker does not take requests with the origin http://localhost:8161. Write the one it takes into Origin: http:// and the --http-host it was created with, such as http://0.0.0.0. It stands in etc/jolokia-access.xml.",
      },
    ],
    [
      "a user who may not read the broker",
      {
        open: refused(
          403,
          "java.lang.Exception",
          "java.lang.Exception : User not authorized to access attribute: Name",
        ),
        kind: "permission",
        message: "This user may not read the broker's name and version. The role needs it in etc/management.xml.",
      },
    ],
  ])("%s of Artemis", async (_what, { kind, message, ...answer }) => {
    expect(await refusal("artemis", answer)).toEqual({ kind, message });
  });

  test.each<[string, Case]>([
    [
      "no such path",
      {
        page: html(404),
        kind: "connection",
        message: NO_BRIDGE("/api/jolokia", "Apache ActiveMQ Classic", "Apache Artemis"),
      },
    ],
    [
      "a wrong password",
      { page: html(401), kind: "authentication", message: "The broker refused the user or the password." },
    ],
    [
      "an address that is not in its list",
      {
        page: html(403),
        kind: "connection",
        message:
          "The broker's web server refused this address or this user. ActiveMQ Classic answers connections from its own machine alone unless Studio's address stands in InetAccessHandler in conf/jetty/jetty-security.xml (conf/jetty.xml in 5.19). Use an SSH tunnel to that machine, add the address, or sign in as a user of the group admins.",
      },
    ],
    [
      "too many requests",
      {
        page: html(429),
        kind: "database",
        message:
          "The broker's web server takes at most a number of requests in a second from one address, 100 unless configured otherwise. Try again.",
      },
    ],
    [
      "another product",
      {
        open: refused(
          404,
          "javax.management.InstanceNotFoundException",
          "No MBean with pattern org.apache.activemq:type=Broker,brokerName=* found for READ request",
        ),
        kind: "connection",
        message:
          "This is the bridge of another product: Apache ActiveMQ Classic is not here. Choose Apache Artemis for it, or check Port.",
      },
    ],
    [
      "an origin the broker does not take",
      {
        open: refused(403, "java.lang.Exception", "Origin http://localhost:8161 is not allowed to call this agent"),
        kind: "connection",
        message:
          "The broker does not take requests with the origin http://localhost:8161. Write one of those in its conf/jolokia-access.xml into Origin, such as http://localhost:8161.",
      },
    ],
  ])("%s of ActiveMQ Classic", async (_what, { kind, message, ...answer }) => {
    expect(await refusal("activemq", answer)).toEqual({ kind, message });
  });

  test("a path that is not the product's own", async () => {
    const server = await bridge({ page: html(404) });
    const connection = { user: "reader-of-another-path", apiPath: "/broker/jolokia" };
    expect(await refusalOf(served().open(openContext(server.port, { engine: "activemq", connection })))).toEqual({
      kind: "connection",
      message:
        "No bridge answers under /broker/jolokia. Check Bridge path: Apache ActiveMQ Classic has it under /api/jolokia.",
    });
  });

  test("an https:// origin over plain HTTP", async () => {
    const open = refused(
      403,
      "java.lang.Exception",
      "java.lang.Exception : Secure origin https://localhost:8161 should not be processed over HTTP",
    );
    expect(await refusal("artemis", { open }, "https://localhost:8161")).toEqual({
      kind: "connection",
      message: "The broker takes an https:// origin over TLS alone. Write Origin with http://.",
    });
  });
});

test("a page of the console that takes no POST is another path than the bridge's", async () => {
  const server = await bridge({ page: html(405) });
  const connection = { user: "reader-of-a-page", apiPath: "/admin" };
  expect(await refusalOf(served().open(openContext(server.port, { engine: "activemq", connection })))).toEqual({
    kind: "connection",
    message: "No bridge answers under /admin. Check Bridge path: Apache ActiveMQ Classic has it under /api/jolokia.",
  });
});
