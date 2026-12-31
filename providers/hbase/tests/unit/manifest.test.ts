/**
 * The manifest: that the SDK admits it and the record serves what it offers, that its grants say what the package does,
 * and that what it tells a user agrees with what the source refuses.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { checkProviderModule, readFunctionSlots } from "@libredb/provider-sdk/calls";
import { composeEngineGrant } from "@libredb/provider-sdk/compose";
import { engineDigests } from "@libredb/provider-sdk/digests";
import { compileManifestValidator, type EditorTokenizer, type ProviderManifest } from "@libredb/provider-sdk/manifest";
import {
  compileTokenizer,
  INITIAL_TOKENIZER_STATE,
  tokenizeEditorLine,
  type TokenizerLineState,
} from "@libredb/provider-sdk/tokenizer";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import { HBASE_COMMANDS, OPTIONS_LEFT_OUT, readCommand } from "../../src/command";
import { HBASE_FUNCTIONS } from "../../src/functions";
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
  expect([...new Set(names.map(({ name }) => name))].sort()).toEqual(Object.keys(HBASE_FUNCTIONS.hbase).sort());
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
  const writes = Object.entries(HBASE_COMMANDS).flatMap(([name, { writes }]) => (writes ? [name] : []));
  expect(engine.statementLanguageData?.confirmation.operations).toEqual(writes);
});

describe("the dialog", () => {
  test("offers the address, the sign-in of a gateway and its path", () => {
    expect(engine.connection.fields).toEqual(["host", "port", "user", "password", "apiPath", "allowInsecureAuth"]);
    expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["database", "namespaces", "tlsServerName"]);
  });

  test("the editor's length is the confirmation's", () => {
    const maxTextBytes = engine.statementLanguageData?.confirmation.maxTextBytes as number;
    const text = (length: number) => `list${" ".repeat(length - 4)}`;
    expect(readCommand(text(maxTextBytes))).toHaveProperty("name", "list");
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
    expect(offered("command").sort()).toEqual(Object.keys(HBASE_COMMANDS).sort());
  });

  test("offers the options a command takes, and none that is left out", () => {
    for (const name of ["scan", "get"] as const) {
      expect(offered(name).sort()).toEqual([...HBASE_COMMANDS[name].options].sort());
      for (const option of offered(name)) expect(OPTIONS_LEFT_OUT).not.toHaveProperty(option);
    }
  });

  test("says what a deleteall takes", () => {
    expect(wordLists.find(({ name }) => name === "deleteCommand")?.detail).toContain("every version up to now");
  });
});

describe("the colours of the editor", () => {
  const { tokenizerData } = manifestJson.engines[0]!.editor.language;
  const tokenizer = compileTokenizer(tokenizerData as EditorTokenizer);
  const drawn = (...lines: string[]) => {
    let state: TokenizerLineState = INITIAL_TOKENIZER_STATE;
    return lines.map((line) => {
      const { tokens, state: next } = tokenizeEditorLine(tokenizer, line, state);
      state = next;
      return tokens
        .map(({ start, token }, at) => [line.slice(start, tokens[at + 1]?.start), token] as const)
        .filter(([, token]) => token !== "plain");
    });
  };

  test("tell a command, its texts, its options and a comment", () => {
    expect(drawn("scan 'a b', {LIMIT => 10} # why")[0]).toEqual([
      ["scan", "keyword"],
      ["'a b'", "string"],
      [",", "operator"],
      ["{", "operator"],
      ["LIMIT", "function"],
      ["=>", "operator"],
      ["10", "number"],
      ["}", "operator"],
      ["# why", "comment"],
    ]);
  });
  test("go on over the lines of one command, and mark what Ruby would replace", () => {
    const [, second] = drawn("put 'orders',", `"r\\x00#{1}"`);
    expect(second?.map(([, token]) => token)).toContain("invalid");
    expect(second?.[0]?.[1]).toBe("string");
  });
});
