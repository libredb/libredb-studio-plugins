/**
 * The manifest: that the SDK admits it and the record serves what it offers, that its grants say what the package does,
 * and that what it tells a user agrees with what the source does.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { checkProviderModule, readFunctionSlots } from "@libredb/provider-sdk/calls";
import { composeEngineGrant } from "@libredb/provider-sdk/compose";
import { engineDigests } from "@libredb/provider-sdk/digests";
import { compileManifestValidator, type ProviderManifest } from "@libredb/provider-sdk/manifest";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import { surrealqlConfirmation } from "../../src/confirmation";
import { refuseWrite } from "../../src/gate";
import { SURREALDB_FUNCTIONS, surrealqlTable } from "../../src/generators";
import record from "../../src/index";
import { KINDS } from "../../src/objects";
import { REFUSED } from "../helpers/statements";

const manifest = manifestJson as unknown as ProviderManifest;
const engine = manifest.engines[0] as ProviderManifest["engines"][number];

test("the SDK's validator admits it", () => {
  const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
  expect(compileManifestValidator(schema).validate(manifestJson)).toMatchObject({ admitted: true });
});

test("the record serves what it offers, and the function table holds what the manifest names", () => {
  expect(checkProviderModule(record)).toEqual([]);
  const { names, unread } = readFunctionSlots(engine);
  expect(unread).toEqual([]);
  expect(names.map(({ name }) => name).sort()).toEqual(Object.keys(SURREALDB_FUNCTIONS.surrealdb).sort());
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
      readsSqlText: false,
      decidesAlone: true,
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
      gate: { module: "src/gate.ts", symbol: "refuseWrite" },
    });
    expect(refuseWrite).toBeFunction();
  });
});

test("the tree's kinds are the ones the source reads", () => {
  expect(engine.objects?.objectKinds.map(({ id }) => id)).toEqual([...KINDS]);
});

test("each word the confirmation answers is one the manifest names", () => {
  const { confirmation } = manifestJson.engines[0]!.statementLanguageData;
  const answered = new Set(
    Object.values(REFUSED).flatMap((text) => {
      const reading = surrealqlConfirmation(text);
      return reading.kind === "operations" ? reading.operations : [];
    }),
  );
  expect([...answered].filter((word) => !confirmation.operations.includes(word))).toEqual([]);
});

test("the button that reads a table states the number it reads", () => {
  const [, count] = /LIMIT (\d+);$/.exec(surrealqlTable(["a", "b", "c"])) ?? [];
  expect(manifestJson.engines[0]!.presentation.labels.selectAction).toBe(`Read ${count} Records`);
});
