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
import { readConnectionOptions } from "../../src/connection-options";
import { DGRAPH_FUNCTIONS } from "../../src/functions";
import record from "../../src/index";
import { countObjects } from "../../src/objects";
import { DGRAPH_ROUTES } from "../../src/routes";
import { reading, SCHEMA } from "../helpers/store";

const manifest = manifestJson as unknown as ProviderManifest;
const engine = manifest.engines[0] as ProviderManifest["engines"][number];

test("the SDK's validator admits it", () => {
  const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
  expect(compileManifestValidator(schema).validate(manifestJson)).toMatchObject({ admitted: true });
});

test("the record serves what it offers, its functions included", () => {
  expect(checkProviderModule(record)).toEqual([]);
  const { names, unread } = readFunctionSlots(engine);
  expect(unread).toEqual([]);
  expect(names.map(({ name }) => name).sort()).toEqual(Object.keys(DGRAPH_FUNCTIONS.dgraph).sort());
});

describe("the grants", () => {
  const { grants } = composeEngineGrant(engine.grants as NonNullable<typeof engine.grants>);

  test("open nothing to a machine, and state that nothing writes", () => {
    expect(grants).toMatchObject({
      writeReach: "none",
      exposable: false,
      statementRead: false,
      agentExecution: false,
      agentCredential: null,
      agentReadings: ["health"],
    });
    expect(engine.agent).toBeUndefined();
    expect(manifest.calls.agent).toBeUndefined();
  });

  test("hold the digests of the manifest's own data", () => {
    expect(grants).toMatchObject(engineDigests(engine));
  });

  test("name the closed table that is there", () => {
    expect(engine.safeguards?.writePaths.editor).toEqual({
      reach: "absent",
      proof: { module: "src/routes.ts", symbol: "DGRAPH_ROUTES" },
    });
    expect(DGRAPH_ROUTES).toBeObject();
  });
});

test("the kinds of the tree are those the package counts, in the same order", async () => {
  const kinds = engine.objects?.objectKinds.map(({ id }) => id);
  expect(kinds).toEqual(Object.keys(await countObjects(reading(SCHEMA).read)));
});

describe("the dialog", () => {
  test("offers the address and the sign-in", () => {
    expect(engine.connection.fields).toEqual([
      ...["host", "port", "user", "password", "tenant", "apiPath", "allowInsecureAuth"],
    ]);
    expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["database", "namespaces", "tlsServerName"]);
  });

  test("binds the namespace to the sign-in, since it decides as whom", () => {
    expect(engine.connection.declaredFields).toMatchObject([
      { name: "tenant", class: "identity", cacheKey: true, agentIdentity: true },
    ]);
    expect(engine.grants?.grants.connectionFieldClasses).toEqual([{ field: "tenant", class: "identity" }]);
  });

  test("its port is the one the source dials", () => {
    const { port } = readConnectionOptions({ connection: { host: "localhost" } }).origin;
    expect(engine.connection.defaults?.port).toBe(port);
  });
});

describe("the dialog's own patterns", () => {
  const patternOf = (field: string) => {
    const format = engine.connection.fieldRules?.find((each) => each.field === field)?.format;
    if (format === undefined) throw new Error(`no pattern of ${field}`);
    return { pattern: new RegExp(format.pattern.source), sentence: format.sentence };
  };
  const refusalOf = (field: string, value: string): string | undefined => {
    try {
      readConnectionOptions({ connection: { host: "localhost", user: "a", password: "b", [field]: value } });
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  };

  test.each<[string, readonly string[]]>([
    ["tenant", ["0", "1", "999999999", "1000000000", "01", "-1", "1.0", " 1", "x"]],
    ["apiPath", ["/", "/graph", "/graph/", "/a/b.c", "/..", "/.a", "/a//b", "//", "a", "/a%20", "/a/./b", "/a/.b"]],
  ])("of %s takes what the package takes, and says what it says", (field, values) => {
    const { pattern, sentence } = patternOf(field);
    for (const value of values) {
      expect([value, refusalOf(field, value)]).toEqual([value, pattern.test(value) ? undefined : sentence]);
    }
  });
});

describe("the editor", () => {
  const { completionData, tokenizerData } = engine.editor?.language ?? {};

  test("offers the words it colours, each once", () => {
    const words = (lists: readonly { name: string; words: readonly string[] }[] = []) =>
      Object.fromEntries(lists.map((list) => [list.name, list.words]));
    const coloured = words(tokenizerData?.wordLists);
    expect(words(completionData?.wordLists as never)).toEqual(coloured);
    const all = Object.values(coloured).flat();
    expect(all.length).toBeGreaterThan(50);
    expect(new Set(all).size).toBe(all.length);
  });
});
