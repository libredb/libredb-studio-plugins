/** The commands Studio writes are read back as what was clicked. */
import { expect, test } from "bun:test";
import { readCommand } from "../../src/command";
import { ICEBERG_FUNCTIONS } from "../../src/functions";
import { spelled } from "../../src/names";

const { icebergDescribe, icebergRowAction } = ICEBERG_FUNCTIONS.iceberg;

const NAMES = [
  "orders",
  "a.b",
  'qu"ote',
  "it's",
  "with blank",
  "a/b",
  "50%",
  "a+b#c?d",
  "..",
  "çay",
  "-minus",
  "--",
  "tables",
  "$(id)",
  "`id`",
  "%2F",
  "back\\slash",
  "a;b",
];

test("a table of any name is described", () => {
  expect(icebergDescribe(["shop", "orders"])).toBe("describe shop.orders");
  for (const namespace of NAMES) {
    for (const name of NAMES) {
      const of = ["outer", namespace, name];
      const command = icebergDescribe([spelled(of.slice(0, 2)), name]);
      expect(readCommand(command)).toEqual({ name: "describe", entity: "any", of });
      const first = icebergDescribe([spelled([namespace]), name]);
      expect(readCommand(first)).toEqual({ name: "describe", entity: "any", of: [namespace, name] });
    }
  }
});

test("each action of a row has its command", () => {
  const path = ["shop", "orders"];
  const table = { kind: "table" };
  expect(["snapshots", "refs", "spec", "properties"].map((id) => icebergRowAction(path, id, table))).toEqual([
    "snapshots shop.orders",
    "list-refs shop.orders",
    "spec shop.orders",
    "properties get table shop.orders",
  ]);
  expect(icebergRowAction(path, "properties", { kind: "view" })).toBe("properties get view shop.orders");
  expect(icebergRowAction([spelled(["-a"]), "b"], "properties", table)).toBe("properties get table -- -a.b");
  expect(readCommand("properties get table -- -a.b")).toMatchObject({ entity: "table", of: ["-a", "b"] });
  expect(() => icebergRowAction(path, "snapshots", { kind: "view" })).toThrow("no such action");
});
