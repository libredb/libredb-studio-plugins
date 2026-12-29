/** Which names of topics a request can be sent for, and how they stand in a path. */
import { describe, expect, test } from "bun:test";
import {
  encoded,
  isPlaceName,
  listedTopic,
  partitionOf,
  readTopic,
  topicText,
  withoutPartition,
} from "../../src/names";

const TOPIC = { tenant: "acme", namespace: "shop", topic: "orders" };
const FORM = "topic is tenant/namespace/topic, or persistent:// and that";

test("a topic is three parts, with its scheme or without", () => {
  expect(readTopic("acme/shop/orders")).toEqual(TOPIC);
  expect(readTopic("persistent://acme/shop/orders")).toEqual(TOPIC);
  expect(topicText(TOPIC)).toBe("acme/shop/orders");
});

test.each(["a%2Fb", "with space", "plus+sign", "q?x=1", "%20", "a&b=c", "şeker", "😀", "x-partition-5", "..."])(
  "%s is the name of a topic",
  (topic) => {
    expect(readTopic(`acme/shop/${topic}`)).toEqual({ ...TOPIC, topic });
  },
);

describe("a name the server cannot be asked for", () => {
  test.each([
    "",
    "acme/shop",
    "acme/shop/",
    "acme/shop/a/b",
    "acme/shop/.",
    "acme/shop/..",
    "../shop/orders",
    "acme/./orders",
    "acme/shop/a;b",
    "acme/shop/a\nb",
    "acme/shop/a\u0000",
    "acme/shop/a\ud800",
    "ac me/shop/orders",
    "acme/sh%2Fop/orders",
    "//orders",
    `acme/shop/${"x".repeat(1_015)}`,
  ])("%j", (text) => {
    expect(readTopic(text)).toEqual({ refusal: expect.stringContaining(FORM) as string });
  });

  test("of another kind of topic", () => {
    expect(readTopic("topic://acme/shop/orders")).toEqual({
      refusal: "The messages of a scalable topic cannot be read over the admin API. Nothing was sent.",
    });
    expect(readTopic("non-persistent://acme/shop/orders")).toEqual({
      refusal: "A non-persistent topic stores no messages. Nothing was sent.",
    });
  });
});

test("a tenant's name has the characters of one, and is no place of a path", () => {
  for (const name of ["acme", "a_b=c:d.e-f", "x".repeat(256), "..."]) expect(isPlaceName(name)).toBe(true);
  for (const name of ["", ".", "..", "a/b", "é", "a b", "a\n", "x".repeat(257)]) expect(isPlaceName(name)).toBe(false);
});

test("a partition is named by its topic and its number, and leads back to it", () => {
  const partition = partitionOf(TOPIC, 12);
  expect(partition.topic).toBe("orders-partition-12");
  expect(withoutPartition(partition)).toEqual(TOPIC);
  expect(withoutPartition(TOPIC)).toBe(TOPIC);
});

/**
 * The names behind which three releases of the server see a partition, 4.0.15, 4.2.6 and 5.0.2 alike: they answer a
 * request for its settings with 412 and for those of any other topic with 404, where neither exists.
 */
test.each([
  ["orders-partition-0", "orders"],
  ["orders-partition-1", "orders"],
  ["orders-partition-2147483647", "orders"],
  ["orders-partition-2147483648", undefined],
  ["orders-partition-4294967296", undefined],
  ["orders-partition-99999999999999999999", undefined],
  ["orders-partition-00", undefined],
  ["orders-partition-01", undefined],
  ["orders-partition-007", undefined],
  ["orders-partition--1", undefined],
  ["orders-partition--0", undefined],
  ["orders-partition-+1", undefined],
  ["orders-partition-", undefined],
  ["orders-partition- 1", undefined],
  ["orders-partition-1x", undefined],
  ["orders-PARTITION-1", undefined],
  ["orders-partition1", undefined],
  ["orders-partition-𝟏", undefined],
  ["a-partition-1-partition-2", "a-partition-1"],
  ["a-partition-x-partition-2", "a-partition-x"],
  ["a-partition--partition-1", "a-partition-"],
  ["a-partition-2-partition-x", undefined],
])("%s is a partition of %s", (topic, whole) => {
  expect(withoutPartition({ ...TOPIC, topic }).topic).toBe(whole ?? topic);
});

test.each(["-partition-1", "orders-partition-٣", "orders-partition-１"])(
  "%s is one for the server alone, which then answers for no settings of it",
  (topic) => {
    expect(withoutPartition({ ...TOPIC, topic }).topic).toBe(topic);
  },
);

test("a listed name is read behind its own namespace alone", () => {
  const read = (name: unknown) => listedTopic(name, "persistent", "acme", "shop");
  expect(read("persistent://acme/shop/a%2Fb")).toBe("a%2Fb");
  for (const name of [
    7,
    null,
    "orders",
    "persistent://acme/other/a",
    "topic://acme/shop/a",
    "persistent://acme/shop/",
  ]) {
    expect(read(name)).toBeUndefined();
  }
});

test("every mark a path gives a meaning is written as its bytes", () => {
  expect(encoded("a%2Fb c+d?e&f=ş!'()*:")).toBe("a%252Fb%20c%2Bd%3Fe%26f%3D%C5%9F%21%27%28%29%2A%3A");
  expect(encoded("a.b-c_d~e")).toBe("a.b-c_d~e");
});
