/** Test Connection's cautions. */
import { expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import { refused, scripted } from "../helpers/scripted";

const ids = async (replies: Parameters<typeof scripted>[0], mode: "std" | "solrcloud" | "unknown", version?: string) =>
  (await checkCautions(scripted(replies).send, { mode, version })).map(({ id }) => id);

test("a tested version with something in it has none", async () => {
  expect(await ids({ cores: { status: { a: {} } } }, "std", "10.1.0")).toEqual([]);
  expect(await ids({ collections: { collections: ["a"] } }, "solrcloud", "9.11.0")).toEqual([]);
});

test("each cause is named", async () => {
  expect(await ids({ cores: { status: {} } }, "std", "8.11.4")).toEqual(["version-not-tested", "nothing-there"]);
  expect(await ids({ collections: (request) => refused(403, request) }, "solrcloud", "10.0.0")).toEqual(["not-listed"]);
  expect(await ids({ collections: (request) => refused(401, request) }, "solrcloud", "10.0.0")).toEqual(["not-listed"]);
  expect(await ids({}, "unknown")).toEqual(["not-listed"]);
  const [caution] = await checkCautions(scripted({ cores: { status: { a: {} } } }).send, {
    mode: "std",
    version: "11.0.0\u202e",
  });
  expect(caution?.text).toBe("This server is Solr 11.0.0\\u202e. The provider has been tested with Solr 9 and 10.");
});
