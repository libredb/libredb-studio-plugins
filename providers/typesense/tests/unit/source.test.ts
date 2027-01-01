/** The source of an object, and what of the server's own JSON is never shown there. */
import { describe, expect, test } from "bun:test";
import type { Kind } from "../../src/objects";
import { readSource } from "../../src/source";
import { capturedSend, VERSIONS } from "../helpers/captures";
import { NO_COLLECTION, NO_ROUTE, NOT_ALLOWED, scripted } from "../helpers/scripted";

type Parts = Awaited<ReturnType<typeof readSource>>["parts"];
const shown = (parts: Parts) =>
  parts.map((part) => [part.id, "unavailable" in part ? part.unavailable : JSON.parse(part.text)]);

describe.each(VERSIONS)("the captured answers of %s", (version) => {
  test("a collection is its schema, and its synonyms and curations where they are kept there", async () => {
    const { send } = capturedSend(version);
    const { parts } = await readSource(send, ["shop"], "collection");
    expect(parts.map(({ id }) => id)).toEqual(version === "29.1" ? ["schema", "synonyms", "curation"] : ["schema"]);
    expect(parts[0]).toMatchObject({ label: "Schema", language: "json", form: "partial", origin: "rendered" });
    const [, schema] = shown(parts)[0] as [string, { name: string; fields: object[] }];
    expect(schema.name).toBe("shop");
    if (version === "29.1") expect(JSON.stringify(shown(parts))).toContain('"overrides"');
  });

  test("an alias is where it leads, with the schema that is there", async () => {
    const { send } = capturedSend(version);
    const alias = shown((await readSource(send, ["all orders"], "alias")).parts);
    expect(alias).toMatchObject([
      ["definition", { name: "all orders", collection_name: "orders" }],
      ["schema", { name: "orders" }],
    ]);
    expect(shown((await readSource(send, ["dangling"], "alias")).parts)[1]).toEqual([
      "schema",
      "The collection this alias names does not exist.",
    ]);
  });

  test("a key is what it is for, without a character of it", async () => {
    const { send } = capturedSend(version);
    const { parts } = await readSource(send, ["0"], "key");
    const [[, key]] = shown(parts) as [[string, object]];
    expect(Object.keys(key).sort()).toEqual([
      "actions",
      "autodelete",
      "collections",
      "description",
      "expires_at",
      "id",
    ]);
    expect(JSON.stringify(parts)).not.toContain("abcd");
  });

  test("everything else is its entry in the list", async () => {
    const { send } = capturedSend(version);
    const named: readonly (readonly [Kind, string])[] = [
      ["preset", "list view"],
      ["stopwords", "common"],
      ["analytics_rule", "popular"],
      ...(version === "29.1"
        ? []
        : ([
            ["synonym_set", "words"],
            ["curation_set", "shop"],
          ] as const)),
    ];
    for (const [kind, name] of named) {
      // oxlint-disable-next-line no-await-in-loop -- one kind at a time.
      const { parts } = await readSource(send, [name], kind);
      expect(JSON.stringify(shown(parts))).toContain(`"${name}"`);
    }
  });
});

describe("the model of a field", () => {
  const sourceOf = async (embed: unknown) => {
    const { send } = scripted({
      collection: { name: "b", fields: [{ name: "v", type: "float[]", embed }] },
      synonyms: NO_ROUTE({ route: "synonyms", name: "b" }),
      overrides: NO_ROUTE({ route: "overrides", name: "b" }),
    });
    const [[, schema]] = shown((await readSource(send, ["b"], "collection")).parts) as [[string, { fields: object[] }]];
    return (schema.fields[0] as { embed: unknown }).embed;
  };

  test("is its name, and the names of what is not shown", async () => {
    const model = {
      model_name: "openai/small",
      api_key: "sk-abcdef",
      url: "https://user:pass@x",
      client_secret: "s",
      query_prefix: "q: ",
    };
    expect(await sourceOf({ from: ["t"], model_config: model })).toEqual({
      from: ["t"],
      model_config: {
        model_name: "openai/small",
        query_prefix: "q: ",
        "not shown": ["api_key", "url", "client_secret"],
      },
    });
    expect(await sourceOf({ from: ["t"], model_config: { model_name: "ts/e5" } })).toEqual({
      from: ["t"],
      model_config: { model_name: "ts/e5" },
    });
  });

  test("is nothing where it is not written as one", async () => {
    for (const embed of ["sk-abcdef", { from: ["t"] }, { model_config: "sk-abcdef" }]) {
      // oxlint-disable-next-line no-await-in-loop -- one form at a time.
      expect(await sourceOf(embed)).toBeNull();
    }
  });
});

describe("a part the key may not read", () => {
  test("says so beside the others", async () => {
    const { send } = scripted({
      collection: { name: "b", fields: [] },
      synonyms: NOT_ALLOWED({ route: "synonyms", name: "b" }),
      overrides: { overrides: [] },
    });
    expect(shown((await readSource(send, ["b"], "collection")).parts)).toEqual([
      ["schema", { name: "b", fields: [] }],
      [
        "synonyms",
        "This key may not read the synonyms of this collection: that needs the action synonyms:get. It may also have expired.",
      ],
      ["curation", { overrides: [] }],
    ]);
  });

  test("a collection that is not there, and a path the server does not have, are the call's own failure", async () => {
    const gone = scripted({
      collection: NO_COLLECTION(),
      synonyms: NO_ROUTE(),
      overrides: NO_ROUTE(),
    });
    await expect(readSource(gone.send, ["books"], "collection")).rejects.toMatchObject({ kind: "query" });
    const other = scripted({ collection: NO_ROUTE(), synonyms: NO_ROUTE(), overrides: NO_ROUTE() });
    await expect(readSource(other.send, ["books"], "collection")).rejects.toMatchObject({ kind: "connection" });
    await expect(readSource(scripted({ presets: { presets: [] } }).send, ["x"], "preset")).rejects.toThrow(
      'The server has no longer what the tree shows as "x".',
    );
  });
});
