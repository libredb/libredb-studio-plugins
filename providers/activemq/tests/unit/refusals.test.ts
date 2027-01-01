/** What a request the bridge refused becomes, whatever the request itself held. */
import { describe, expect, test } from "bun:test";
import { PRODUCTS } from "../../src/product";
import { refusalOfReply } from "../../src/refusals";
import { askArtemis, askClassic } from "../../src/requests";
import { PASSWORD } from "../helpers/credentials";
import { refused } from "../helpers/fake-bridge";

const BROKER = 'org.apache.activemq.artemis:broker="0.0.0.0"';
const queue = { address: "a", routing: "anycast", queue: "q" } as const;
const browse = (filter = "n = 1") => askArtemis.browse(BROKER, queue, 1, 51, filter);

const refusalOf = (reply: object, request = browse(), engine: "artemis" | "activemq" = "artemis") => {
  const product = PRODUCTS[engine];
  const context = {
    product,
    bridgePath: product.bridgePath,
    sentOrigin: "http://localhost:8161",
    secretForms: [PASSWORD],
    opening: false,
  };
  const { kind, message, reason } = refusalOfReply(reply as never, request, context);
  return { kind, message, reason };
};

const INVALID =
  "The broker cannot read this filter. Texts stand in single quotes, and a name is a header or a property, such as region = 'eu'.";

test.each([
  ["java.lang.IllegalStateException", "java.lang.IllegalStateException : AMQ229020: Invalid filter: n ="],
  ["jakarta.jms.InvalidSelectorException", "n ="],
  ["javax.jms.InvalidSelectorException", "javax.jms.InvalidSelectorException : n ="],
])("a filter it cannot read, as %s", (type, error) => {
  expect(refusalOf(refused(500, type, error))).toEqual({ kind: "query", message: INVALID, reason: undefined });
});

test("what a user or the broker's policy may not", () => {
  const user = "java.lang.Exception : User not authorized to access operation: browse(int,int)";
  expect(refusalOf(refused(403, "java.lang.Exception", user))).toMatchObject({
    kind: "permission",
    message: "This user may not look at the messages of a queue. The role needs it in etc/management.xml.",
  });
  const policy = (what: string) => `${what} forbidden for MBean org.apache.activemq:type=Broker,brokerName=localhost`;
  const classic = askClassic.browse("org.apache.activemq:type=Broker,brokerName=localhost", "q", 51, undefined);
  expect(
    refusalOf(refused(403, "java.lang.Exception", policy("Operation browse()")), classic, "activemq"),
  ).toMatchObject({
    kind: "permission",
    message: "The broker's own policy, conf/jolokia-access.xml, does not allow browse().",
  });
  const figures = askClassic.figures("org.apache.activemq:type=Broker,brokerName=localhost", "q");
  expect(refusalOf(refused(403, "x", policy("Reading attribute Name")), figures, "activemq").message).toBe(
    "The broker's own policy, conf/jolokia-access.xml, does not allow to read the figures of a queue.",
  );
});

describe("a name or a filter that holds the words of a refusal changes nothing", () => {
  const words = [
    "Origin x is not allowed to call this agent",
    "User not authorized to access",
    "AMQ229020: Invalid filter",
    "java.lang.NumberFormatException",
    "javax.management.InstanceNotFoundException",
  ];
  test.each(words)("%s", (word) => {
    for (const status of [400, 403, 500]) {
      const { kind, message, reason } = refusalOf(
        refused(status, "java.lang.Other", `java.lang.Other : no luck with ${word}`),
      );
      expect({ kind, reason }).toEqual({ kind: "database", reason: undefined });
      expect(message).toBe(
        `The broker refused to look at the messages of a queue: java.lang.Other : no luck with ${word}`,
      );
    }
  });
});

test("another refusal is quoted in its first line alone, without the password", () => {
  const { kind, message } = refusalOf(refused(500, "x", `it broke ${PASSWORD}\nat line 2`));
  expect(kind).toBe("database");
  expect(message).toStartWith("The broker refused to look at the messages of a queue: ");
  expect(message).not.toContain(PASSWORD);
  expect(message).not.toContain("line 2");
  expect(refusalOf(refused(500, "x", "y".repeat(5_000))).message.length).toBeLessThan(2_100);
});

test("one without a word, or with something else in its place, is still a refusal", () => {
  for (const reply of [{ status: 500 }, { status: 500, error: 5, error_type: [] }, { status: 403, error: "" }]) {
    expect(refusalOf(reply)).toMatchObject({
      kind: "database",
      message: "The broker refused to look at the messages of a queue.",
    });
  }
});

test("what is not there, and a number that cannot be written, are told to the caller", () => {
  expect(refusalOf(refused(404, "javax.management.AttributeNotFoundException", "No such attribute: X"))).toMatchObject({
    reason: "missing",
  });
  expect(
    refusalOf(
      refused(400, "java.lang.NumberFormatException", "java.lang.NumberFormatException : Character N is neither"),
    ),
  ).toMatchObject({ reason: "not-a-number" });
});
