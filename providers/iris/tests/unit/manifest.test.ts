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
import { TESTED } from "../../src/cautions";
import { readConnectionOptions } from "../../src/connection-options";
import record from "../../src/index";
import { KINDS } from "../../src/objects";
import { refuseWrite } from "../../src/read-only";
import { SIGN_IN } from "../helpers/credentials";

const manifest = manifestJson as unknown as ProviderManifest;
const engine = manifest.engines[0] as ProviderManifest["engines"][number];

test("the SDK's validator admits it", () => {
  const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
  expect(compileManifestValidator(schema).validate(manifestJson)).toMatchObject({ admitted: true });
});

test("the record serves what it offers and the function it names", () => {
  expect(checkProviderModule(record)).toEqual([]);
  expect(readFunctionSlots(engine)).toMatchObject({ names: [{ name: "irisLiteral" }], unread: [] });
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

describe("the dialog", () => {
  const { fields, refused = [], fieldRules = [], defaults } = engine.connection;

  test("offers the namespace and the path, and refuses a list, a schema and a TLS name", () => {
    expect(fields).toEqual(["host", "port", "user", "password", "database", "apiPath", "allowInsecureAuth"]);
    expect(refused.map(({ field }) => field)).toEqual(["namespaces", "schema", "tlsServerName"]);
  });

  test("states the port, the missing fields and the form of the path as the source does", () => {
    const read = (connection: object) =>
      readConnectionOptions({ connection: { host: "localhost", ...SIGN_IN, ...connection } as never });
    expect(read({}).origin.port).toBe(Number(defaults?.port));
    const said = (work: () => unknown): string => {
      try {
        work();
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("nothing was refused");
    };
    for (const field of ["user", "password"]) {
      expect(fieldRules.find((rule) => rule.field === field)?.required).toBe(said(() => read({ [field]: "" })));
    }
    const format = fieldRules.find((rule) => rule.field === "apiPath")?.format;
    expect(format?.sentence).toBe(said(() => read({ apiPath: "/a?b" })));
    const pattern = new RegExp(format?.pattern.source ?? "", format?.pattern.flags);
    for (const path of ["/api/atelier", "/a/b/", "/../a", "/a//b", "a", "/a%20", "/", "/a/.", "/a.b"]) {
      const isTaken = ((): boolean => {
        try {
          read({ apiPath: path });
          return true;
        } catch {
          return false;
        }
      })();
      expect([path, pattern.test(path)]).toEqual([path, isTaken]);
    }
  });
});

test("the tree's kinds are the ones the source reads", () => {
  expect(engine.objects?.objectKinds.map(({ id }) => id)).toEqual([...KINDS]);
});

test("the releases it was tested with are those Test Connection knows", async () => {
  const [entry] = manifest.compatibility ?? [];
  expect(entry?.versions).toEqual({ kind: "list", list: [...TESTED] });
});
