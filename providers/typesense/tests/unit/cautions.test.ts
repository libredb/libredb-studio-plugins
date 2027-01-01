/** Test Connection's cautions: which key and which server each of them is for. */
import { describe, expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import { capturedSend, VERSIONS } from "../helpers/captures";
import { NOT_ALLOWED, refused, scripted } from "../helpers/scripted";

const idsOf = async (...args: Parameters<typeof checkCautions>) => (await checkCautions(...args)).map(({ id }) => id);
const READER = { keys: NOT_ALLOWED({ route: "keys" }), collections: [{ name: "a" }] };

test.each(VERSIONS)("the bootstrap key of %s is one that can do more than read", async (version) => {
  expect(await idsOf(capturedSend(version).send, version)).toEqual(["admin-key"]);
  expect(await idsOf(capturedSend(version, ({ route }) => route === "keys").send, version)).toEqual([]);
});

describe("the version", () => {
  test.each([
    ["29.1", true],
    ["29.9.3", true],
    ["30.0", true],
    ["30.2.rc1", true],
    ["29.0", false],
    ["28.0", false],
    ["31.0", false],
    ["nightly", false],
    ["", false],
  ])("%j is one that was tried: %j", async (version, tried) => {
    expect(await idsOf(scripted(READER).send, version)).toEqual(tried ? [] : ["version-not-tested"]);
  });

  test("is shown, or said to be unknown", async () => {
    const [other] = await checkCautions(scripted(READER).send, "28.0");
    expect(other?.text).toBe("This server is Typesense 28.0. The provider has been tested with 29.1 and 30.2.");
    expect(await idsOf(scripted(READER).send, undefined)).toEqual(["version-unknown"]);
  });
});

test("an empty tree has its cause", async () => {
  expect(await idsOf(scripted({ ...READER, collections: [] }).send, "30.2")).toEqual(["no-collections"]);
  const closed = { ...READER, collections: NOT_ALLOWED({ route: "collections" }) };
  expect(await idsOf(scripted(closed).send, "30.2")).toEqual(["not-listed"]);
});

test("a failure that is no refusal of the key ends the check", async () => {
  for (const route of ["keys", "collections"] as const) {
    const { send } = scripted({ ...READER, [route]: refused(500, "broken", { route }) });
    // oxlint-disable-next-line no-await-in-loop -- one list at a time.
    await expect(checkCautions(send, "30.2")).rejects.toThrow("broken.");
  }
});
