/** A collection's source: the server's own words of it, part by part. */
import { expect, test } from "bun:test";
import { readSource } from "../../src/source";
import { captured, VERSIONS } from "../helpers/captures";
import { DATABASE, ID } from "../helpers/fake-server";
import { scripted } from "../helpers/scripted";

/** The most characters a part shows. */
const MOST = 1_048_576;

const textsOf = ({ parts }: Awaited<ReturnType<typeof readSource>>) =>
  parts.map((part) => ("text" in part ? (JSON.parse(part.text) as unknown) : part.unavailable));

test.each(VERSIONS)(
  "of Chroma %s says how the collection is set up, and where the columns come from",
  async (version) => {
    const { body } = captured(version, `GET ${DATABASE}/collections/docs`);
    const { send, requests } = scripted({ collection: body });
    const source = await readSource(send, ["default_database", "docs"], "collection");
    expect(source).toMatchObject({ path: ["default_database", "docs"], kind: "collection" });
    expect(source.parts.map(({ id }) => id)).toEqual([
      "collection",
      "configuration",
      ...(version === "1.0.0" ? [] : ["schema"]),
      "sampled",
    ]);
    const [collection, configuration] = textsOf(source);
    expect(collection).toMatchObject({ name: "docs", tenant: "default_tenant", database: "default_database" });
    expect(collection).not.toHaveProperty("schema");
    expect(configuration).toBeObject();
    expect(textsOf(source).at(-1)).toBe(
      "The columns of metadata come from at most the first 50 records, so a key few records have may be missing.",
    );
    expect(requests).toHaveLength(1);
  },
);

test("a part that its indentation makes too large is shown without it, and one that is too large so is not", async () => {
  const deep = `${"[".repeat(97)}${Array.from({ length: 20_000 }, () => "0").join()}${"]".repeat(97)}`;
  const { send } = scripted({
    collection: `{"id":"${ID}","name":"docs","configuration_json":${deep},"schema":{"a":"${"x".repeat(MOST)}"}}`,
  });
  const { parts } = await readSource(send, ["d", "docs"], "collection");
  expect(parts[1]).toMatchObject({ id: "configuration", text: deep });
  expect(parts[2]).toEqual({
    id: "schema",
    label: "Schema",
    unavailable: "This is longer than 1 MiB of JSON, the most that is shown.",
  });
});

test("the indentation is counted as it is written, whatever the texts hold", async () => {
  const entry = '{[,:]}\\"';
  const lengthOf = (entries: number) => JSON.stringify({ a: Array(entries).fill(entry) }, null, 2).length;
  // The largest list whose indented form still fits: each entry adds the same.
  const count = 1 + Math.floor((MOST - lengthOf(1)) / (lengthOf(2) - lengthOf(1)));
  expect(lengthOf(count)).toBeWithin(MOST - 20, MOST + 1);
  for (const more of [0, 1]) {
    const value = { a: Array.from({ length: count + more }, () => entry) };
    const { send } = scripted({ collection: { id: ID, name: "docs", configuration_json: value } });
    // oxlint-disable-next-line no-await-in-loop -- one source at a time, so a failure names its own.
    const [, part] = (await readSource(send, ["d", "docs"], "collection")).parts;
    expect(part).toMatchObject({ text: more === 0 ? JSON.stringify(value, null, 2) : JSON.stringify(value) });
  }
});

test("an empty list and an empty object take no line of their own", async () => {
  const value = { a: [], b: {}, c: [[], {}] };
  const { send } = scripted({ collection: { id: ID, name: "docs", schema: value } });
  const { parts } = await readSource(send, ["d", "docs"], "collection");
  expect(parts[1]).toMatchObject({ text: JSON.stringify(value, null, 2) });
});
