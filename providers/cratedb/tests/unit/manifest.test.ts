/**
 * The manifest: that the SDK admits it and the record serves what it offers, that its grants say what the package does,
 * and that what it tells a user agrees with what the source refuses.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { checkProviderModule, readFunctionSlots } from "@libredb/provider-sdk/calls";
import { composeEngineGrant } from "@libredb/provider-sdk/compose";
import { engineDigests } from "@libredb/provider-sdk/digests";
import { compileManifestValidator, type ProviderManifest } from "@libredb/provider-sdk/manifest";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import { checkCautions } from "../../src/cautions";
import { readConnectionOptions } from "../../src/connection-options";
import record from "../../src/index";
import { countObjects } from "../../src/objects";
import { frontOf, refuseWrite } from "../../src/read-only";
import { scripted } from "../helpers/captures";

const manifest = manifestJson as unknown as ProviderManifest;
const engine = manifest.engines[0] as ProviderManifest["engines"][number];

test("the SDK's validator admits it", () => {
  const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
  expect(compileManifestValidator(schema).validate(manifestJson)).toMatchObject({ admitted: true });
});

test("the record serves what it offers, and needs no function of its own", () => {
  expect(checkProviderModule(record)).toEqual([]);
  expect(readFunctionSlots(engine)).toEqual({ names: [], unread: [] });
});

describe("the grants", () => {
  const { grants } = composeEngineGrant(engine.grants as NonNullable<typeof engine.grants>);

  test("open nothing to a machine, and state that writes are guarded", () => {
    expect(grants).toMatchObject({
      writeReach: "guarded",
      exposable: false,
      statementRead: false,
      agentExecution: false,
      agentCredential: null,
      agentReadings: ["health"],
      readsSqlText: true,
    });
    expect(engine.agent).toBeUndefined();
    expect(manifest.calls.agent).toBeUndefined();
  });

  test("hold the digests of the manifest's own data", () => {
    expect(grants).toMatchObject(engineDigests(engine));
  });

  test("name the gate that is there", () => {
    expect(engine.safeguards?.writePaths.editor).toEqual({
      reach: "gated",
      gate: { module: "src/read-only.ts", symbol: "refuseWrite" },
    });
    expect(refuseWrite).toBeFunction();
  });
});

test("the kinds of the tree are those the package counts, in the same order", async () => {
  const kinds = engine.objects?.objectKinds.map(({ id }) => id);
  const { send } = scripted(() => [["kind text", "n bigint"], []]);
  expect(kinds).toEqual(Object.keys(await countObjects(send, "doc")));
});

test("the dialog offers the address, the sign-in and the schema, and dials the port of the source", () => {
  expect(engine.connection.fields).toEqual(["host", "port", "user", "password", "database", "allowInsecureAuth"]);
  expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["namespaces", "tlsServerName"]);
  const { port } = readConnectionOptions({ connection: { host: "localhost" } }).origin;
  expect(engine.connection.defaults?.port).toBe(port);
});

test("the versions of the caution are those the manifest names as tested", async () => {
  const facts = { version: "1.0", user: "a", schema: "doc" };
  const { send } = scripted(() => [["one integer"], []]);
  const [caution] = await checkCautions(send, {
    facts,
    readOnly: false,
    hasProof: true,
    schema: undefined,
    filtered: (text) => text,
  });
  for (const { version } of manifest.compatibility[0]!.tested) expect(caution?.text).toContain(version);
});

test("Studio asks before each word that is not a read and changes more than rows", () => {
  const { confirmForms } = (engine.sqlText as unknown as { grammar: { confirmForms: string[][] } }).grammar;
  for (const [word = ""] of confirmForms) expect(frontOf(word).isRead).toBe(false);
});

test("the grid edits a cell of one value, a member of an object too, and none of a whole object or an array", () => {
  const { sqlWriting, safeguards } = manifestJson.engines[0]!;
  expect(sqlWriting.forms.inlineRowEdit).toBe("offered");
  const refused = new RegExp(safeguards.inlineEditRefusedColumns.type);
  const kept = ["bigint", "text", "boolean", "ip", "timestamp with time zone", "numeric", "character"];
  const whole = ["object", "geo_point", "geo_shape", "float_vector", "bit", "text_array", "object_array"];
  expect([...kept, ...whole].filter((type) => refused.test(type))).toEqual(whole);
});
