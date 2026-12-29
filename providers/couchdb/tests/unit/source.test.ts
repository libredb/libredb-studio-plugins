/** An object's source: what is asked for each kind, and what a user without a right to a part sees. */
import { describe, expect, test } from "bun:test";
import { readSource } from "../../src/source";
import { captured, VERSIONS } from "../helpers/captures";
import { NOT_ALLOWED, scripted } from "../helpers/scripted";

const textsOf = ({ parts }: Awaited<ReturnType<typeof readSource>>) =>
  parts.map((part) => ("text" in part ? (JSON.parse(part.text) as unknown) : part.unavailable));

describe.each(VERSIONS)("CouchDB %s", (version) => {
  const { send, requests } = scripted({
    database: captured(version, "GET /shop").body,
    security: captured(version, "GET /shop/_security").body,
    indexes: captured(version, "GET /shop/_index").body,
    designs: captured(version, "GET /shop/_design_docs?include_docs=true&limit=1001").body,
  });

  test("a database's documents: its figures, who may use it and its indexes, and where the columns come from", async () => {
    const source = await readSource(send, ["shop", "_all_docs"], "documents");
    expect(source.parts.map(({ id }) => id)).toEqual(["database", "security", "indexes", "sampled"]);
    expect(textsOf(source)).toMatchObject([
      { db_name: "shop", doc_count: 6 },
      { members: { names: ["reader"] } },
      { total_rows: 2 },
      expect.stringContaining("at most the first 50 documents"),
    ]);
    expect(requests.map(({ route }) => route).sort()).toEqual(["database", "indexes", "security"]);
  });

  test("a view with its function, and a design document as it is", async () => {
    const [view] = textsOf(await readSource(send, ["shop", "main/count"], "view"));
    expect(view).toEqual({
      design: "main",
      name: "count",
      language: "javascript",
      map: "function (doc) { emit([doc.type, doc.name], 1); }",
      reduce: "_count",
    });
    const [design] = textsOf(await readSource(send, ["shop", "idx"], "design"));
    expect(design).toMatchObject({ _id: "_design/idx", language: "query" });
  });

  test("a view or a design document that is gone says so", async () => {
    for (const [name, kind] of [
      ["main/nope", "view"],
      ["nope/count", "view"],
      ["nope", "design"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one object at a time, so a failure names its own.
      await expect(readSource(send, ["shop", name], kind)).rejects.toThrow("no such object: refresh the tree");
    }
  });
});

test("a part the user may not read says so, and another failure is the answer", async () => {
  const some = scripted({ database: { db_name: "d" }, security: NOT_ALLOWED(), indexes: { indexes: [] } });
  const [database, access] = textsOf(await readSource(some.send, ["d", "_all_docs"], "documents"));
  expect([database, access]).toEqual([{ db_name: "d" }, expect.stringContaining("may not")]);
  const gone = scripted({ security: {}, indexes: {} });
  await expect(readSource(gone.send, ["d", "_all_docs"], "documents")).rejects.toMatchObject({ kind: "query" });
});

test("a part is shown without indentation where indenting it would take more than 1,000,000 characters, and cut at as many", async () => {
  const deep = JSON.parse(`${"[".repeat(90)}${Array.from({ length: 20_000 }, () => "0").join()}${"]".repeat(90)}`);
  const long = { a: "x".repeat(1_000_000) };
  const { send } = scripted({ database: { deep }, security: long, indexes: { indexes: [] } });
  const { parts } = await readSource(send, ["d", "_all_docs"], "documents");
  expect(parts[0]).toMatchObject({ id: "database", text: JSON.stringify({ deep }) });
  expect(parts[0]).not.toHaveProperty("truncated");
  expect(parts[1]).toMatchObject({
    id: "security",
    text: JSON.stringify(long).slice(0, 1_000_000),
    truncated: { limit: 1_000_000, reason: "the source read was bounded at 1,000,000 characters by its caller" },
  });
  expect(parts[2]).toMatchObject({ id: "indexes", text: '{\n  "indexes": []\n}' });
});
