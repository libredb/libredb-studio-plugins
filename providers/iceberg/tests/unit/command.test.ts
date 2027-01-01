/** The editor's command line: what it takes, and what it is told where it takes none. */
import { describe, expect, test } from "bun:test";
import { readCommand } from "../../src/command";
import { NAME_FORM } from "../../src/names";

test.each([
  ["list", { name: "list" }],
  ["pyiceberg list shop.eu # a comment", { name: "list", of: ["shop", "eu"] }],
  ["list-views shop", { name: "list-views", of: ["shop"] }],
  ["describe shop", { name: "describe", of: ["shop"], entity: "any" }],
  ["describe shop.orders --entity view", { name: "describe", of: ["shop", "orders"], entity: "view" }],
  ["describe --entity=namespace shop", { name: "describe", of: ["shop"], entity: "namespace" }],
  ["schema shop.orders", { name: "schema", of: ["shop", "orders"] }],
  ["schema --id 007 shop.orders", { name: "schema", of: ["shop", "orders"], id: "7" }],
  ["spec shop.orders", { name: "spec", of: ["shop", "orders"] }],
  ["list-refs --type tag shop.orders", { name: "list-refs", of: ["shop", "orders"], type: "tag" }],
  ["snapshots shop.eu.orders", { name: "snapshots", of: ["shop", "eu", "orders"] }],
  ["history shop.orders", { name: "history", of: ["shop", "orders"] }],
  ["properties get table shop.orders", { name: "properties get", entity: "table", of: ["shop", "orders"] }],
  [
    "properties get namespace shop owner",
    { name: "properties get", entity: "namespace", of: ["shop"], property: "owner" },
  ],
  [`describe '"a.b".orders'`, { name: "describe", of: ["a.b", "orders"], entity: "any" }],
  [`describe "\\"a.b\\".orders"`, { name: "describe", of: ["a.b", "orders"], entity: "any" }],
  [`describe '"it'\\''s".orders'`, { name: "describe", of: ["it's", "orders"], entity: "any" }],
  ["describe -- -a.-b", { name: "describe", of: ["-a", "-b"], entity: "any" }],
  ["snapshots -- --entity.b", { name: "snapshots", of: ["--entity", "b"] }],
])("takes %s", (text, command) => {
  expect(readCommand(text)).toEqual(command as never);
});

const FORM_OF_DESCRIBE = "Write describe [--entity any|namespace|table|view] <name>.";

describe("is told why", () => {
  test.each([
    ["", "Write one command. It takes list, list-views, describe, schema,"],
    ["tables", "This is no command of this editor."],
    ["toString shop", "This is no command of this editor."],
    ["select 1", "This editor reads the metadata of a catalog and no rows. Write list, or describe shop.orders."],
    ["drop table shop.orders", "drop writes, and this editor only reads."],
    ["properties set table shop.orders a b", "properties set writes, and this editor only reads."],
    ["properties", "Write properties get table|namespace|view <name> [<property>]."],
    ["properties get shop.orders", "Write properties get table|namespace|view <name> [<property>]."],
    ["files shop.orders", "files reads the data's own files."],
    ["uuid shop.orders", "describe shows it."],
    ["--catalog lake list", "The connection holds the address and the sign-in. Leave out --catalog."],
    ["list --uri=http://x", "The connection holds the address and the sign-in. Leave out --uri."],
    ["describe --json shop", FORM_OF_DESCRIBE],
    ["describe shop orders", FORM_OF_DESCRIBE],
    ["describe", FORM_OF_DESCRIBE],
    ["describe --entity column shop", "--entity takes any, namespace, table or view."],
    ["describe --entity table --entity view a.b", "describe takes --entity once."],
    ["describe a.b --entity", "--entity needs a value."],
    ["schema --id -1 a.b", "--id takes a number from 0 to 2147483647."],
    ["schema --id 2147483648 a.b", "--id takes a number from 0 to 2147483647."],
    ["list-refs --type main a.b", "--type takes branch or tag."],
    ["snapshots shop", "Write the namespace too, as in shop.orders."],
    ["describe --entity view big", "Write the namespace too, as in shop.orders."],
    ["describe a..b", NAME_FORM],
    ["describe 'a b'", NAME_FORM],
  ])("%s", (text, refusal) => {
    const read = readCommand(text);
    expect("refusal" in read ? read.refusal : read).toStartWith(refusal as never);
  });

  // A shell takes these quotes away, and the name would have three parts.
  test.each([[`describe "a.b".orders`], [`describe a."b.c"`], [`describe 'a.b'.orders`], ["describe a\\.b.c"]])(
    "a name that is not quoted as a whole: %s",
    (text) => {
      expect(readCommand(text)).toEqual({
        refusal: `A name with a quote in it stands between single quotes as a whole, as in '"a.b".orders'.`,
      });
    },
  );

  test.each([["list; list"], ["list && list"], ["list $(id)"], ["list\nlist"], ["list 'a"]])(
    "a text that is more than one command, or none: %s",
    (text) => {
      expect(readCommand(text)).toHaveProperty("refusal");
    },
  );

  test("a text of more than 64 KiB, before it is read", () => {
    const text = (length: number) => `list${" ".repeat(length - 4)}`;
    expect(readCommand(text(65_536))).toEqual({ name: "list" });
    expect(readCommand(text(65_537))).toEqual({ refusal: "The command is larger than 64 KiB." });
  });
});
