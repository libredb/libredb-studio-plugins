/** Test Connection's cautions. */
import { expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import { refusalOf } from "../../src/refusals";
import { PASSWORD } from "../helpers/credentials";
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

test("a listing that fails for another reason than a refusal fails the check with the server's own answer", async () => {
  const { send } = scripted({ collections: (request) => refused(500, request, "no live nodes") });
  await expect(checkCautions(send, { mode: "solrcloud", version: "10.1.0" })).rejects.toMatchObject({
    kind: "database",
    message: expect.stringContaining("no live nodes"),
  });
});

test.each<[string, number, readonly string[], string]>([
  [
    "a missing permission",
    403,
    [PASSWORD],
    "This user may not list collections or cores, so the tree stays empty. Grant collection-admin-read or core-admin-read, or name the collection in the editor.",
  ],
  [
    "a sign-in the server refuses",
    401,
    [PASSWORD],
    "The server refused the sign-in. Check User and Password; this connection offers Basic sign-in alone. Until then the tree stays empty.",
  ],
  [
    "a sign-in the server asks for",
    401,
    [],
    "The server asks for a user name and a password. Until then the tree stays empty.",
  ],
])("a listing that ends with %s says that", async (_what, status, secretForms, text) => {
  const { send } = scripted({
    collections: (request) => refusalOf(status, undefined, { request, basePath: "/solr", secretForms }),
  });
  expect(await checkCautions(send, { mode: "solrcloud", version: "10.1.0" })).toEqual([{ id: "not-listed", text }]);
});
