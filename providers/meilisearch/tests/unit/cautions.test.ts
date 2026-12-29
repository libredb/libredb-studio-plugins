/** Test Connection's cautions. */
import { expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import { NOT_ALLOWED, refused, scripted } from "../helpers/scripted";

const cautions = async (version: string | undefined, indexes: unknown = { results: [{}] }, hasKey = true) =>
  (await checkCautions(scripted({ indexes }).send, { version, hasKey })).map(({ id }) => id);

test("a tested server with a key and an index gets none", async () => {
  for (const version of ["1.35.1", "1.60.2", "1.99.0"]) {
    // oxlint-disable-next-line no-await-in-loop -- one version after the other.
    expect(await cautions(version)).toEqual([]);
  }
});

test("a version nobody tried is named with those that were", async () => {
  for (const version of ["1.34.9", "2.0.0", "0.30.5", "nightly\u202e"]) {
    // oxlint-disable-next-line no-await-in-loop -- one version after the other.
    expect(await cautions(version)).toEqual(["version-not-tested"]);
  }
  const [caution] = await checkCautions(scripted({ indexes: { results: [{}] } }).send, {
    version: "2.0.0\u202e",
    hasKey: true,
  });
  expect(caution?.text).toBe(
    "This server is Meilisearch 2.0.0\\u202e. The provider has been tested with 1.35.1 and 1.60.2.",
  );
  expect(await cautions(undefined)).toEqual(["version-unknown"]);
});

test("an empty tree says which of its causes it has", async () => {
  expect(await cautions("1.60.2", { results: [] })).toEqual(["no-indexes"]);
  expect(await cautions("1.60.2", NOT_ALLOWED())).toEqual(["not-listed"]);
  await expect(cautions("1.60.2", refused(500, "internal", "broken"))).rejects.toThrow("broken");
});

test("a server that asks nobody for a key is told of", async () => {
  expect(await cautions("1.60.2", { results: [{}] }, false)).toEqual(["no-key-asked"]);
});
