/** The requests Studio writes for a click, which its editor sends as they are: each must be one the package reads. */
import { expect, test } from "bun:test";
import { pulsarRowAction, pulsarSelect, pulsarTable } from "../../src/functions";
import { readRequest } from "../../src/request";

const PATH = ["acme", "shop", "orders"];
const column = (name: string) => ({ name, type: "string" }) as never;
const PLAIN = [column("id"), column("value")];
const PARTITIONED = [column("id"), column("partition"), column("value")];
const scope = (kind: string) => ({ kind, readOnly: false });

test("a click reads the last messages, and Generate Request every one", () => {
  expect(pulsarTable(PATH, PLAIN)).toBe('{"messages": {"topic": "acme/shop/orders", "from": "last", "limit": 50}}');
  expect(pulsarTable(PATH, [])).toBe(pulsarTable(PATH, PLAIN));
  expect(pulsarTable(PATH, PARTITIONED)).toBe(
    '{"messages": {"topic": "acme/shop/orders", "partition": 0, "from": "last", "limit": 50}}',
  );
  expect(pulsarSelect(PATH, PLAIN)).toBe('{"messages": {"topic": "acme/shop/orders", "from": "first"}}');
  expect(pulsarSelect(PATH, PARTITIONED)).toBe(
    '{"messages": {"topic": "acme/shop/orders", "partition": 0, "from": "first"}}',
  );
});

test("the action of a row lists its subscriptions", () => {
  expect(pulsarRowAction(PATH, "subscriptions", scope("topic"))).toBe(
    '{"subscriptions": {"topic": "acme/shop/orders"}}',
  );
  expect(pulsarRowAction(PATH, "subscriptions", scope("partitioned_topic"))).toBe(
    '{"subscriptions": {"topic": "acme/shop/orders", "partition": 0}}',
  );
  expect(() => pulsarRowAction(PATH, "delete", scope("topic"))).toThrow("no such action");
});

test("a request names the topic it was written for, whatever the name holds, and never says that it may be opened", () => {
  for (const topic of ["a", 'a"b', "$&", "ünï", "a\u202eb", "a\u200bb", "a b?c#d%2F", "a\\b", "🙂", "__proto__"]) {
    const path = ["acme", "shop", topic];
    for (const text of [
      pulsarTable(path, PLAIN),
      pulsarSelect(path, PARTITIONED),
      pulsarRowAction(path, "subscriptions", scope("topic")),
    ]) {
      expect(readRequest(text)).toMatchObject({ topic: { tenant: "acme", namespace: "shop", topic }, mayOpen: false });
      expect(text).not.toMatch(/[\u200b\u202e\n]/);
    }
  }
});
