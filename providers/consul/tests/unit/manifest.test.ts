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
import { CONSUL_COMMANDS, readCommand } from "../../src/command";
import { CONSUL_FUNCTIONS } from "../../src/functions";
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
  expect([...new Set(names.map(({ name }) => name))].sort()).toEqual(Object.keys(CONSUL_FUNCTIONS.consul).sort());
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

test("the confirmation names every command that writes", () => {
  const writes = Object.entries(CONSUL_COMMANDS).flatMap(([name, { writes }]) => (writes ? [name] : []));
  expect(engine.statementLanguageData?.confirmation.operations).toEqual(writes);
});

describe("the dialog", () => {
  test("offers the address, the token and the datacenter", () => {
    expect(engine.connection.fields).toEqual(["host", "port", "password", "database", "allowInsecureAuth"]);
    expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["user", "namespaces", "tlsServerName"]);
  });

  test("the editor's length is the confirmation's", () => {
    const maxTextBytes = engine.statementLanguageData?.confirmation.maxTextBytes as number;
    const text = (length: number) => `kv get a${" ".repeat(length - 8)}`;
    expect(readCommand(text(maxTextBytes))).toHaveProperty("key", "a");
    expect(readCommand(text(maxTextBytes + 1))).toHaveProperty("refusal");
  });
});

describe("the completion", () => {
  const { wordLists, positions } = manifestJson.engines[0]!.editor.language.completionData;
  const offered = (state: string) =>
    positions
      .filter(({ states }) => states.includes(state))
      .flatMap(({ offers }) =>
        offers.flatMap(({ words }) => wordLists.find(({ name }) => name === words)?.words ?? []),
      );

  test("offers the commands of the table and no other", () => {
    expect(offered("command")).toEqual(["kv", "catalog", "health"]);
    const pairs = offered("command").flatMap((first) => offered(first).map((second) => `${first} ${second}`));
    expect(pairs.sort()).toEqual(Object.keys(CONSUL_COMMANDS).sort());
  });

  test("offers only flags the command takes", () => {
    const flags = (state: string) => offered(state).flatMap((word) => /^-([a-z0-9-]+?)=?$/.exec(word)?.[1] ?? []);
    for (const state of ["get", "put", "delete"] as const) {
      const known = Object.keys(CONSUL_COMMANDS[`kv ${state}`].flags);
      expect(flags(state).length).toBeGreaterThan(1);
      for (const flag of flags(state)) expect(known).toContain(flag);
    }
  });

  test("says what a delete under a prefix reaches", () => {
    expect(wordLists.find(({ name }) => name === "recurseDelete")?.detail).toContain("app reaches apple too");
  });
});
