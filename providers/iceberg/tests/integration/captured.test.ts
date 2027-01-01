/**
 * Every call Studio makes, against what each catalog answered (tests/fixtures, written by tests/live/captures.ts): what
 * the package makes of it, and that a word planted anywhere in an answer is in nothing that it says.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { CAPTURED_PRODUCTS, captured, type CapturedAnswer, everyCall, FIXTURES, replayed } from "../helpers/captured";
import type { TakeOver } from "../helpers/catalog-server";
import { session } from "../helpers/session";

/** The products with views, with nested namespaces, and with the whole history of a table. */
const WITHOUT: Readonly<Record<string, readonly string[]>> = {
  "nessie-0.110.2": ["history"],
  "unity-catalog-0.8.0": ["views", "nested"],
};
const has = (product: string, what: string): boolean => !WITHOUT[product]?.includes(what);

/** Answers from `answers`, each of them changed by `change`, and notes what was not captured. */
function replay(
  answers: Readonly<Record<string, CapturedAnswer>>,
  change: (body: string) => string = (body) => body,
): { readonly taken: TakeOver; readonly missing: string[] } {
  const missing: string[] = [];
  const taken: TakeOver = ({ target }) => {
    const answer = answers[target];
    if (answer === undefined) {
      missing.push(target);
      return { status: 404, body: "" };
    }
    return replayed({ ...answer, body: change(answer.body) });
  };
  return { taken, missing };
}

async function told(product: string, change?: (body: string) => string) {
  const { connection, answers } = captured(product);
  const { taken, missing } = replay(answers, change);
  const one = await session({ connection, taken });
  const all = await everyCall(one.provider, one.handle);
  return { all: all as Readonly<Record<string, { rows: Record<string, unknown>[]; notices: string[] }>>, missing };
}

test("every product of the manifest was captured", () => {
  expect(CAPTURED_PRODUCTS).toHaveLength(8);
});

describe.each(CAPTURED_PRODUCTS.map((product) => [product] as const))("%s", (product) => {
  test("is read as the live check reads it", async () => {
    const { all, missing } = await told(product);
    expect(missing).toEqual([]);
    const names = all["list shop"]?.rows.map(({ kind, name }) => `${kind} ${name}`);
    expect(names).toContain("table shop.orders");
    expect(names?.includes("namespace shop.eu")).toBe(has(product, "nested"));
    expect(names?.includes("view shop.big_orders")).toBe(has(product, "views"));
    const snapshots = all["snapshots shop.orders"]?.rows;
    expect(snapshots).toHaveLength(has(product, "history") ? 5 : 1);
    expect(snapshots?.[0]).toMatchObject({ snapshot_id: "9007199254772669", operation: "append", total_records: 50 });
    expect(all["snapshots shop.customers"]).toEqual({
      rows: [],
      notices: ["This table has no snapshot: nothing was written to it yet."],
    });
    expect(all["describe shop.orders"]?.rows).toContainEqual({ property: "records", value: 50 });
    expect(all["schema shop.orders"]?.rows.map(({ name }) => name)).toEqual([
      "id",
      "placed",
      "amount",
      "customer",
      "customer.name",
      "customer.city",
      "tags",
      "tags.element",
    ]);
    expect(all["list none"]).toBe(
      "The namespace none does not exist, or this sign-in may not see it." as unknown as (typeof all)[string],
    );
    expect(all["source of a view"]).toEqual(
      has(product, "views") ? expect.objectContaining({ parts: expect.any(Array) }) : expect.any(String),
    );
    expect(all).toMatchObject({ health: { databaseSize: "N/A" }, columns: { detail: { path: ["shop", "orders"] } } });
  });

  test("keeps what it sends of keys out of everything that is said", async () => {
    const { all } = await told(product);
    expect(captured(product).answers).not.toEqual({});
    expect(JSON.stringify(all)).not.toMatch(/planted-|removed-by-the-capture/);
  });

  test("a word planted in every object of every answer is in nothing that is said", async () => {
    const names = readFileSync(path.join(FIXTURES, "secret-names.txt"), "utf8").trim().split("\n");
    let objects = 0;
    const plant = (value: unknown, of = ""): unknown => {
      if (Array.isArray(value)) return value.map((each) => plant(each));
      if (typeof value !== "object" || value === null) return value;
      const own = Object.entries(value).map(([name, each]) => [name, plant(each, name)] as const);
      // The names of branches and tags are the table's own, and each has an object.
      if (of === "refs") return Object.fromEntries(own);
      const secrets = ["unknown-member", "my.own", ...names.slice((objects * 20) % names.length).slice(0, 20)];
      objects += 1;
      return Object.fromEntries([...secrets.map((name) => [name, "planted-word"] as const), ...own]);
    };
    const isPlain = (body: string): boolean => body.startsWith("{");
    const { all } = await told(product, (body) => (isPlain(body) ? JSON.stringify(plant(JSON.parse(body))) : body));
    expect(objects).toBeGreaterThan(200);
    expect(JSON.stringify(all)).not.toContain("planted-word");
    expect(all["snapshots shop.orders"]?.rows).toHaveLength(has(product, "history") ? 5 : 1);
  });
});
