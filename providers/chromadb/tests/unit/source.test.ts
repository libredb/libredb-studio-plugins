/** A collection's source: the server's own words of it, part by part. */
import { expect, test } from "bun:test";
import { readSource } from "../../src/source";
import { captured, VERSIONS } from "../helpers/captures";
import { DATABASE } from "../helpers/fake-server";
import { scripted } from "../helpers/scripted";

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
