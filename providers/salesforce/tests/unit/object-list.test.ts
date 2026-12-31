/** Which objects of Describe Global the tree shows, and in which folder. By the page on DescribeGlobalResult. */
import { expect, test } from "bun:test";
import { listOf } from "../../src/object-list";
import type { Json } from "../helpers/fake-salesforce";
import { listed } from "../helpers/org";

const of = (...sobjects: readonly Json[]) => listOf(JSON.stringify({ encoding: "UTF-8", sobjects }));

test.each<[string, Json, string]>([
  ["Account", {}, "standard"],
  ["FAQ__kav", {}, "standard"],
  ["Thing__c", {}, "custom"],
  ["Remote__x", {}, "custom"],
  ["Big__b", {}, "custom"],
  ["Limits__c", { customSetting: true }, "setting"],
  ["Rule__mdt", {}, "setting"],
  ["AccountHistory", { associateEntityType: "History" }, "related"],
  ["Thing__Share", { associateEntityType: "Share" }, "related"],
  ["Thing__Share", { associateEntityType: null }, "standard"],
])("%s %j is %s", (name, more, kind) => {
  expect(of(listed(name, more))).toEqual([{ name, kind: kind as never, isUsed: false }]);
});

test("what no query can read and what Salesforce hides is left out, and the rest stands by name", () => {
  const names = of(
    listed("b"),
    listed("Event__e", { queryable: false }),
    listed("Old", { deprecatedAndHidden: true }),
    listed("C"),
    listed("A", { mruEnabled: true }),
  );
  expect(names.map(({ name, isUsed }) => [name, isUsed])).toEqual([
    ["A", true],
    ["C", false],
    ["b", false],
  ]);
});

test("20,000 objects are listed and one more is told", () => {
  const many = (count: number) => Array.from({ length: count }, (_, at) => ({ name: `A${at}`, queryable: true }));
  expect(of(...many(20_000))).toHaveLength(20_000);
  expect(() => of(...many(20_001))).toThrow("This org lists more than 20,000 objects, more than the tree lists.");
});

test("an answer that is no such list is refused", () => {
  for (const text of ["{}", "[]", "x", '{"sobjects":{}}', '{"sobjects":[1]}', '{"sobjects":[{"queryable":true}]}']) {
    expect(() => listOf(text)).toThrow("did not answer as the Salesforce API does");
  }
  expect(() => of(listed("Account; DROP"))).toThrow("did not answer as the Salesforce API does");
});
