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
import { SOLR_FUNCTIONS } from "../../src/functions";
import record from "../../src/index";
import { EDITOR_OPERATIONS } from "../../src/operations";
import { readRequest } from "../../src/request";
import { refuseWrite } from "../../src/write-policy";
import { USER_FIELDS } from "../helpers/credentials";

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
  expect(names.map(({ name }) => name).sort()).toEqual(Object.keys(SOLR_FUNCTIONS.solr).sort());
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
      gate: { module: "src/write-policy.ts", symbol: "refuseWrite" },
    });
    expect(refuseWrite).toBeFunction();
  });
});

test("the confirmation names every write that changes a document", () => {
  const writes = Object.entries(EDITOR_OPERATIONS).flatMap(([name, { writes }]) =>
    writes && name !== "commit" ? [name] : [],
  );
  expect(engine.statementLanguageData?.confirmation.operations).toEqual(writes);
});

describe("the dialog", () => {
  test("offers the address, the sign-in and the path", () => {
    expect(engine.connection.fields).toEqual(["host", "port", "user", "password", "apiPath", "allowInsecureAuth"]);
    expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["database", "namespaces", "tlsServerName"]);
  });

  const PREFIXES = ["/solr", "/a/b/", "solr", "/", "/a//b", "/../x", "/a/.", "/a b", "/a?b", "/a#b", "/a%2Fb", "/é"];
  test.each(PREFIXES)("takes or refuses the path prefix %s as the source does, in the same words", (apiPath) => {
    const rule = engine.connection.fieldRules?.find(({ field }) => field === "apiPath") as {
      format: { pattern: { source: string }; sentence: string };
    };
    const taken = () => readConnectionOptions({ connection: { host: "localhost", ...USER_FIELDS, apiPath } });
    if (new RegExp(rule.format.pattern.source).test(apiPath)) expect(taken).not.toThrow();
    else expect(taken).toThrow(rule.format.sentence);
  });

  test("the editor's length is the confirmation's", () => {
    const maxTextBytes = engine.statementLanguageData?.confirmation.maxTextBytes as number;
    const text = (length: number) => `{"query":{"collection":"a"}}${" ".repeat(length - 28)}`;
    expect(readRequest(text(maxTextBytes))).toHaveProperty("collection", "a");
    expect(readRequest(text(maxTextBytes + 1))).toHaveProperty("refusal");
  });
});
