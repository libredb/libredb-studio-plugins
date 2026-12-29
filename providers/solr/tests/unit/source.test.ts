/** The source of each kind of object. */
import { expect, test } from "bun:test";
import type { ObjectSourcePart } from "@libredb/provider-sdk/calls";
import { readSource } from "../../src/source";
import { refused, scripted } from "../helpers/scripted";

const schema = { schema: { name: "default-config", version: 1.7 } };
const part = (id: string, label: string, value: unknown): ObjectSourcePart => ({
  id,
  label,
  text: JSON.stringify(value, null, 2),
  language: "json",
  form: "partial",
  origin: "rendered",
});

test("a collection's is its schema and its state", async () => {
  const state = { cluster: { live_nodes: [], collections: { products: { shards: {} } } } };
  const { send, requests } = scripted({ schema, collectionState: state });
  expect(await readSource(send, ["products"], "collection")).toEqual({
    path: ["products"],
    kind: "collection",
    parts: [part("schema", "Schema", schema.schema), part("state", "State", { shards: {} })],
  });
  expect(requests.map(({ name }) => name)).toEqual(["products", "products"]);
});

test("a core's is its schema and its status, with every digit", async () => {
  const { send } = scripted({ schema, coreStatus: { status: { products: { index: { version: 9 } } } } });
  const { parts } = await readSource(send, ["products"], "core");
  expect(parts).toEqual([part("schema", "Schema", schema.schema), part("status", "Status", { index: { version: 9 } })]);
});

test("an alias's is what it stands for, and the schema behind it", async () => {
  const aliases = { aliases: { goods: "a,b" }, properties: { goods: { owner: "shop" } } };
  const { send } = scripted({ schema, aliases });
  const { parts } = await readSource(send, ["goods"], "alias");
  expect(parts).toEqual([
    part("definition", "Definition", { name: "goods", collections: ["a", "b"], properties: { owner: "shop" } }),
    part("schema", "Schema", schema.schema),
  ]);
});

test("a part this user may not read says so", async () => {
  const { send } = scripted({ schema, collectionState: (request) => refused(403, request) });
  const { parts } = await readSource(send, ["products"], "collection");
  expect(parts[1]).toEqual({
    id: "state",
    label: "State",
    unavailable: "This user may not read the state of this collection.",
  });
});

test("an object that is gone, or an answer without it, is no source", async () => {
  for (const [kind, replies] of [
    ["collection", { collectionState: { cluster: { collections: {} } } }],
    ["core", { coreStatus: { status: { products: {} } } }],
    ["alias", { aliases: { aliases: {} } }],
  ] as const) {
    const { send } = scripted({ schema, ...replies });
    // oxlint-disable-next-line no-await-in-loop -- one kind at a time, so a failure names it.
    await expect(readSource(send, ["products"], kind)).rejects.toThrow(`This server has no ${kind} named products.`);
  }
});

test("a part is shown without indentation where indenting it would take more than 1,000,000 characters, and cut at as many", async () => {
  const deep = JSON.parse(`${"[".repeat(60)}${Array.from({ length: 20_000 }, () => "0").join()}${"]".repeat(60)}`);
  const long = { a: "x".repeat(1_000_000) };
  const { send } = scripted({
    schema: { schema: { deep } },
    collectionState: { cluster: { collections: { products: long } } },
  });
  const { parts } = await readSource(send, ["products"], "collection");
  expect(parts[0]).toEqual({ ...part("schema", "Schema", {}), text: JSON.stringify({ deep }) } as ObjectSourcePart);
  expect(parts[1]).toMatchObject({
    id: "state",
    text: JSON.stringify(long).slice(0, 1_000_000),
    truncated: { limit: 1_000_000, reason: "the source read was bounded at 1,000,000 characters by its caller" },
  });
});
