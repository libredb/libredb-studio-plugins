/** The source of an index: which members of the server's answers it shows, and that it only names the others. */
import { describe, expect, test } from "bun:test";
import { readSource } from "../../src/source";
import { capturedSend, VERSIONS } from "../helpers/captures";
import { NOT_ALLOWED, refused, scripted } from "../helpers/scripted";

const textOf = (part: unknown) => JSON.parse((part as { text: string }).text) as Record<string, unknown>;

describe.each(VERSIONS)("the captured answers of %s", (version) => {
  test("are three parts, each the server's own JSON", async () => {
    const { parts, path, kind } = await readSource(capturedSend(version).send, ["movies"], "index");
    expect([path, kind]).toEqual([["movies"], "index"]);
    expect(parts.map(({ id, label }) => [id, label])).toEqual([
      ["index", "Index"],
      ["settings", "Settings"],
      ["statistics", "Statistics"],
    ]);
    expect(textOf(parts[0])).toMatchObject({ uid: "movies", primaryKey: "id" });
    expect(textOf(parts[1])).toMatchObject({ sortableAttributes: ["id", "year"] });
    expect(textOf(parts[2])).toMatchObject({ numberOfDocuments: 5_000, fieldDistribution: { id: 5_000 } });
    // Every member of a tested version is on a list.
    for (const part of parts) expect(textOf(part)).not.toHaveProperty("not shown");
  });

  test("show of an embedder what it does, and name what may hold a credential", async () => {
    const { parts } = await readSource(capturedSend(version).send, ["remote"], "index");
    expect(JSON.stringify(parts)).not.toContain("value-of-the-embedder");
    const { embedders } = textOf(parts[1]) as { embedders: { other: Record<string, unknown> } };
    expect(embedders.other.source).toBe("rest");
    expect(embedders.other["not shown"]).toEqual(expect.arrayContaining(["url", "request", "response", "headers"]));
  });
});

test("a member of a later version is named and not shown, wherever it stands", async () => {
  const replies = {
    index: { uid: "i", later: "value-1" },
    settings: { later: "value-2", embedders: { a: { source: "rest", later: "value-3" }, b: "value-4" } },
    indexStats: { later: ["value-5"] },
  };
  const { parts } = await readSource(scripted(replies).send, ["i"], "index");
  expect(JSON.stringify(parts)).not.toContain("value-");
  expect(parts.map((part) => textOf(part))).toEqual([
    { uid: "i", "not shown": ["later"] },
    { embedders: { a: { source: "rest", "not shown": ["later"] }, b: null }, "not shown": ["later"] },
    { "not shown": ["later"] },
  ]);
});

test.each([[["value-1"]], ["value-1"], [null]])(
  "embedders that are no list of embedders by name are not shown: %j",
  async (embedders) => {
    const { parts } = await readSource(
      scripted({ index: {}, settings: { embedders }, indexStats: {} }).send,
      ["i"],
      "index",
    );
    expect(textOf(parts[1])).toEqual({ embedders: null });
  },
);

test("a part this key may not read says so, and another failure ends the call", async () => {
  const { parts } = await readSource(
    scripted({ index: { uid: "i" }, settings: NOT_ALLOWED(), indexStats: {} }).send,
    ["i"],
    "index",
  );
  expect(parts[1]).toEqual({ id: "settings", label: "Settings", unavailable: expect.any(String) });
  const broken = scripted({ index: {}, settings: refused(500, "internal", "broken"), indexStats: {} });
  await expect(readSource(broken.send, ["i"], "index")).rejects.toThrow("broken");
  await expect(readSource(scripted({ index: [], settings: {}, indexStats: {} }).send, ["i"], "index")).rejects.toThrow(
    "not one of Meilisearch",
  );
  await expect(readSource(scripted({}).send, ["i", "x"], "index")).rejects.toMatchObject({
    kind: "refused-before-send",
  });
});

test("a long text is cut where the bound says", async () => {
  const synonyms = Object.fromEntries(Array.from({ length: 60_000 }, (_, at) => [`w${at}`, ["a", "b"]]));
  const { parts } = await readSource(
    scripted({ index: {}, settings: { synonyms }, indexStats: {} }).send,
    ["i"],
    "index",
  );
  expect(parts[1]).toHaveProperty("truncated");
});
