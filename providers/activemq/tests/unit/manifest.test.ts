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
import { DIALECTS } from "../../src/dialect";
import { ACTIVEMQ_FUNCTIONS } from "../../src/functions";
import record from "../../src/index";
import { PRODUCTS } from "../../src/product";
import { ACTIVEMQ_REQUESTS } from "../../src/requests";
import { USER_FIELDS } from "../helpers/credentials";

const manifest = manifestJson as unknown as ProviderManifest;
const ENGINES = [
  ["artemis", "Apache Artemis", "artemis/artemis"],
  ["activemq", "Apache ActiveMQ Classic", "admin/admin"],
] as const;

test("the SDK's validator admits it", () => {
  const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
  expect(compileManifestValidator(schema).validate(manifestJson)).toMatchObject({ admitted: true });
});

test("the record serves what it offers", () => {
  expect(checkProviderModule(record)).toEqual([]);
  expect(manifest.calls.agent).toBeUndefined();
});

describe.each(ENGINES)("%s", (id, name, pair) => {
  const engine = manifest.engines.find((each) => each.id === id) as ProviderManifest["engines"][number];
  const product = PRODUCTS[id];
  const { connection } = engine;

  test("has the functions it names, and the kinds the source lists", () => {
    const { names, unread } = readFunctionSlots(engine);
    expect(unread).toEqual([]);
    expect(new Set(names.map((each) => each.name))).toEqual(new Set(Object.keys(ACTIVEMQ_FUNCTIONS[id])));
    expect(engine.displayName).toBe(product.name);
    expect(product.name).toBe(name);
    const kinds = engine.objects?.objectKinds ?? [];
    expect(kinds.map((kind) => [kind.id, kind.sourceLanguage !== undefined])).toEqual(
      Object.entries(DIALECTS[id].kinds).map(([kind, { source }]) => [kind, source !== undefined]),
    );
  });

  test("opens nothing to a machine, and states that nothing writes", () => {
    const { grants } = composeEngineGrant(engine.grants as NonNullable<typeof engine.grants>);
    expect(grants).toMatchObject({
      writeReach: "none",
      exposable: false,
      statementRead: false,
      agentExecution: false,
      agentCredential: null,
      agentReadings: ["health"],
      connectionFieldClasses: [{ field: "origin", class: "identity" }],
      ...engineDigests(engine),
    });
    expect(engine.agent).toBeUndefined();
    expect(engine.safeguards?.writePaths.editor).toEqual({
      reach: "absent",
      proof: { module: "src/requests.ts", symbol: "ACTIVEMQ_REQUESTS" },
    });
    expect(ACTIVEMQ_REQUESTS[id]).toBeObject();
  });

  const rule = (field: string) =>
    connection.fieldRules?.find((each) => each.field === field) as {
      readonly required?: string;
      readonly format: { readonly pattern: { readonly source: string }; readonly sentence: string };
    };
  const reading = (fields: object) => () =>
    readConnectionOptions({ connection: { host: "localhost", ...USER_FIELDS, ...fields } }, product);

  test("the dialog offers the address, the sign-in, the path and the origin", () => {
    expect(connection.fields).toEqual(["host", "port", "user", "password", "apiPath", "origin", "allowInsecureAuth"]);
    expect(connection.refused?.map(({ field }) => field)).toEqual(["database", "namespaces", "tlsServerName"]);
    expect(connection.defaults?.port).toBe(8161);
    const hint = connection.dialog?.hints?.find(({ field }) => field === "apiPath")?.text;
    expect(hint).toStartWith(`Leave empty for ${product.bridgePath}.`);
    expect(reading({})().bridgePath).toBe(product.bridgePath);
    expect(rule("apiPath").format.sentence).toContain(` such as ${product.bridgePath}: `);
    for (const field of ["user", "password"]) {
      const sentence = rule(field).required as string;
      expect(sentence).toBe(`${name} needs a user and a password. Nothing was sent.`);
      expect(reading({ [field]: "" })).toThrow(sentence);
    }
    expect(JSON.stringify(connection)).toContain(`${pair} is the account of the broker's own examples`);
  });

  const PATHS = [
    "/mq/console/jolokia",
    "/a/b/",
    "mq",
    "/",
    "/a//b",
    "/../x",
    "/a/.",
    "/a b",
    "/a?b",
    "/a#b",
    "/a%2Fb",
    "/\u00e9",
    "/a\n",
  ];
  test.each(PATHS)("takes or refuses a path as the source does, in the same words: %j", (apiPath) => {
    const { pattern, sentence } = rule("apiPath").format;
    if (new RegExp(pattern.source).test(apiPath)) expect(reading({ apiPath })).not.toThrow();
    else expect(reading({ apiPath })).toThrow(sentence);
  });

  test("the browser leaves an origin as it is typed, since the broker compares it letter by letter", () => {
    const origin = connection.declaredFields?.find(({ name }) => name === "origin");
    expect(origin?.dialog?.control).toEqual({ kind: "text", typing: "verbatim", monospace: true });
  });

  const ORIGINS = [
    ...["http://localhost:8161", "https://mq.example", "http://0.0.0.0", "http://[::1]:8161", "http://a_b.c-d:1"],
    ...[
      "localhost",
      "ftp://a",
      "http://a/",
      "http://a:b",
      "http://a b",
      "http://a\r\nx: y",
      "http://a:123456",
      "HTTP://a",
      "http://u:p@a",
      "null",
      "*",
    ],
  ];
  test.each(ORIGINS)("takes or refuses an origin as the source does, in the same words: %j", (origin) => {
    const { pattern, sentence } = rule("origin").format;
    if (new RegExp(pattern.source).test(origin)) expect(reading({ origin })().sentOrigin).toBe(origin);
    else expect(reading({ origin })).toThrow(sentence);
  });
});
