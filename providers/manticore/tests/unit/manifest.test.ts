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
import record from "../../src/index";
import { KINDS } from "../../src/objects";
import { refuseWrite } from "../../src/read-only";
import { readStatement } from "../../src/text";
import source from "../fixtures/source-words.json" with { type: "json" };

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

test("no column profile is offered: it counts a column and asks for null, and the server does neither", () => {
  expect(engine.editor.withholdsColumnProfile).toBe(true);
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

test("the dialog offers the sign-in, and refuses a database, a name space and a TLS name", () => {
  expect(engine.connection.fields).toEqual(["host", "port", "user", "password", "allowInsecureAuth"]);
  expect(engine.connection.refused?.map(({ field }) => field)).toEqual(["database", "namespaces", "tlsServerName"]);
});

test("the tree's kinds are the ones the source reads", () => {
  expect(engine.objects?.objectKinds.map(({ id }) => id)).toEqual(Object.keys(KINDS));
});

/** What Studio asks about in every engine, by its first word. */
const SHARED = new Set("DELETE DROP TRUNCATE ALTER GRANT REVOKE UPDATE MERGE".split(" "));
/** What is sent without a question: a read, and what adds a row or a table and takes nothing away. */
const UNASKED = new Set("SELECT SHOW DESC DESCRIBE EXPLAIN CALL INSERT CREATE COMMENT SYSFILTERS".split(" "));

test("each first word of the server's grammar and of its second process is asked about, let through or refused", () => {
  const forms = engine.sqlText?.grammar?.confirmForms ?? [];
  const asked = new Set(forms.map(([first]) => first as string));
  const words = new Set(Object.values(source).flatMap(({ firstWords }) => firstWords.split(" ")));
  for (const more of "BACKUP RESTORE PURGE ENABLE DISABLE DEBUG".split(" ")) words.add(more);
  const isRefused = (word: string): boolean => {
    try {
      refuseWrite({ readOnly: false, statement: readStatement(`${word} x`) });
      return false;
    } catch {
      return true;
    }
  };
  const open = [...words].filter(
    (word) => !SHARED.has(word) && !UNASKED.has(word) && !asked.has(word) && !isRefused(word),
  );
  expect(open).toEqual([]);
  // SET reaches the server in one form alone, which is asked about.
  expect(isRefused("SET")).toBe(true);
  expect(forms).toContainEqual(["SET", "GLOBAL"]);
});
