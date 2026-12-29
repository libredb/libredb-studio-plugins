/**
 * The manifest: that the SDK admits it and the record serves what it offers, that its grants say what the package does,
 * and that what it tells a user agrees with what the source takes and refuses.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { checkProviderModule, readFunctionSlots } from "@libredb/provider-sdk/calls";
import { composeEngineGrant } from "@libredb/provider-sdk/compose";
import { engineDigests } from "@libredb/provider-sdk/digests";
import { compileManifestValidator, type ProviderManifest } from "@libredb/provider-sdk/manifest";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import { readCommand, ZOOKEEPER_COMMANDS } from "../../src/command";
import { zookeeperConfirmation } from "../../src/confirmation";
import { ZOOKEEPER_FUNCTIONS } from "../../src/functions";
import record from "../../src/index";
import { refuseWrite } from "../../src/write-policy";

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
  expect(new Set(names.map(({ name }) => name))).toEqual(new Set(Object.keys(ZOOKEEPER_FUNCTIONS.zookeeper)));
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

describe("the editor", () => {
  const { confirmation } = engine.statementLanguageData as NonNullable<typeof engine.statementLanguageData>;

  test("asks before each write but create, which replaces nothing", () => {
    const writes = Object.entries(ZOOKEEPER_COMMANDS).flatMap(([name, { writes }]) => (writes ? [name] : []));
    expect(confirmation.operations).toEqual(writes.filter((name) => name !== "create"));
  });

  test("takes as long a text as the confirmation reads", () => {
    const text = (length: number) => `ls /${" ".repeat(length - 4)}`;
    const most = confirmation.maxTextBytes as number;
    expect(readCommand(text(most))).toHaveProperty("name", "ls");
    expect(readCommand(text(most + 1))).toHaveProperty("refusal");
  });

  test("completes the commands of the table, and lists that a node may be made with", () => {
    const lists = engine.editor.language.completionData?.wordLists ?? [];
    const words = (...names: string[]) =>
      lists.filter(({ name }) => names.includes(name)).flatMap((list) => list.words);
    expect(words("commands", "openCreate").toSorted()).toEqual(Object.keys(ZOOKEEPER_COMMANDS).toSorted());
    expect(words("createFlags")).toEqual(Object.keys(ZOOKEEPER_COMMANDS.create.flags));
    for (const list of words("ownAccess", "openAccess")) {
      expect(zookeeperConfirmation(`create /a x ${list}`)).toEqual({ kind: "operations", operations: [] });
    }
    expect(lists.find(({ name }) => name === "openCreate")?.detail).toBe(
      "without an access list the node is open to everybody",
    );
  });
});

test("the dialog offers the address and the sign-in, and refuses what a connection has none of", () => {
  expect(engine.connection.fields).toEqual(["host", "port", "user", "password", "signIn", "allowInsecureAuth"]);
  expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["database", "namespaces", "tlsServerName"]);
});

test("the releases it was tested with are the three of the caution", () => {
  expect(manifest.compatibility?.[0]?.tested?.map(({ version }) => version)).toEqual(["3.8.8", "3.9.7", "3.10.0"]);
});
