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
import { readCommand } from "../../src/command";
import { readConnectionOptions } from "../../src/connection-options";
import { LDAP_FUNCTIONS } from "../../src/functions";
import record from "../../src/index";
import { LDAP_REQUESTS } from "../../src/requests";
import { failure } from "../helpers/line";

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
  expect(new Set(names.map(({ name }) => name))).toEqual(new Set(Object.keys(LDAP_FUNCTIONS.ldap)));
});

describe("the grants", () => {
  const { grants } = composeEngineGrant(engine.grants as NonNullable<typeof engine.grants>);

  // Security: an entry is a person's data, so nothing but the health of the server is open to a machine.
  test("open nothing to a machine, and state that nothing is written", () => {
    expect(grants).toMatchObject({
      writeReach: "none",
      exposable: false,
      statementRead: false,
      agentExecution: false,
      agentCredential: null,
      agentReadings: ["health"],
      connectionFieldClasses: [
        { field: "signIn", class: "identity" },
        { field: "tlsStart", class: "identity" },
      ],
    });
    expect(engine.agent).toBeUndefined();
    expect(manifest.calls.agent).toBeUndefined();
  });

  test("hold the digests of the manifest's own data", () => {
    expect(grants).toMatchObject(engineDigests(engine));
  });

  test("name the table of what is sent, in which nothing writes", () => {
    expect(engine.safeguards?.writePaths.editor).toEqual({
      reach: "absent",
      proof: { module: "src/requests.ts", symbol: "LDAP_REQUESTS" },
    });
    expect(Object.keys(LDAP_REQUESTS).toSorted()).toEqual([
      "bind",
      "bindExternal",
      "search",
      "startTls",
      "unbind",
      "whoAmI",
    ]);
  });
});

test("the editor completes what the command takes", () => {
  const lists = engine.editor.language.completionData?.wordLists ?? [];
  const words = (name: string) => lists.find((list) => list.name === name)?.words ?? [];
  const values: Readonly<Record<string, string>> = { "-b": "dc=x", "-s": "base", "-z": "5", "-l": "5", "-M": "" };
  const options = lists.filter(({ name }) => name.startsWith("option")).flatMap((list) => list.words);
  expect(options.toSorted()).toEqual(Object.keys(values).toSorted());
  for (const option of options) readCommand(`${words("tool")[0]} ${option} ${values[option]}`);
  expect(words("scopes").map((scope) => readCommand(`ldapsearch -s ${scope}`).scope as string)).toEqual([
    "base",
    "one",
    "sub",
  ]);
  expect(readCommand(`ldapsearch ${words("attributes").join(" ")}`).attributes).toEqual(["*", "+"]);
});

describe("the dialog", () => {
  const { fields, refused, dialog, tls } = engine.connection;

  test("offers the address, the sign-in and the base, and refuses what a connection has none of", () => {
    expect(fields).toEqual(["host", "port", "user", "password", "database", "signIn", "tlsStart", "allowInsecureAuth"]);
    expect(refused?.map(({ field }) => field)).toEqual(["namespaces", "tlsServerName"]);
    expect(tls?.modes).toContain("verify-full");
  });

  test("offers in its selects what the source takes", async () => {
    const choices = (name: string) =>
      dialog?.options?.find(({ field }) => field === name)?.choices.map(({ value }) => value) ?? [];
    const certificate = { mode: "require", clientCert: "C", clientKey: "K" } as const;
    for (const signIn of choices("signIn")) {
      const own = signIn === "simple" ? { user: "cn=a", password: "b" } : {};
      for (const tlsStart of choices("tlsStart")) {
        const connection = { host: "h", port: 389, signIn, tlsStart, ...own };
        const options = readConnectionOptions({
          connection,
          tls: signIn === "certificate" ? certificate : { mode: "require" },
        });
        expect(options.signIn.kind as string).toBe(signIn);
      }
    }
    expect([choices("signIn").length, choices("tlsStart").length]).toEqual([3, 2]);
    const other = { host: "h", port: 389, signIn: "other" };
    expect((await failure(() => readConnectionOptions({ connection: other }))).kind).toBe("config");
  });
});

test("the releases it was tested with are the four of the live checks", () => {
  const tested = manifest.compatibility?.map(({ product, tested: list }) => [
    product,
    list?.map(({ version }) => version),
  ]);
  expect(tested).toEqual([
    ["OpenLDAP", ["2.4.57", "2.6.15"]],
    ["389 Directory Server", ["3.1.2"]],
    ["Samba AD", ["4.23.15"]],
  ]);
});
