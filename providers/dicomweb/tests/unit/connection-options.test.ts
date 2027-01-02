/** The connection's fields: where it goes, how it signs in, and what it is refused for before a socket exists. */
import { describe, expect, test } from "bun:test";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { type ConnectionInput, readConnectionOptions, type SignIn } from "../../src/connection-options";

type Fields = Record<string, string | number | boolean>;
const LOCAL = { host: "127.0.0.1", port: 8042, apiPath: "/dicom-web" };
const SECURE = { mode: "verify-system" } as const;
const read = (fields: Fields = {}, rest: Omit<ConnectionInput, "connection"> = {}) =>
  readConnectionOptions({ connection: { ...LOCAL, ...fields }, ...rest });
const OAUTH = { authMethod: "oauth", user: "client", password: "s/ecret", tokenUrl: "http://127.0.0.1:8042/token" };
const addressOf = (signIn: SignIn) => {
  if (signIn.by !== "token") throw new Error("expected a token address");
  return signIn.address;
};

describe("the address", () => {
  test("holds the base path without an end slash, and / is none", () => {
    expect(read().basePath).toBe("/dicom-web");
    expect(read({ apiPath: "/dicomWeb/a/" }).basePath).toBe("/dicomWeb/a");
    expect(read({ apiPath: "/" })).toMatchObject({ basePath: "", address: "http://127.0.0.1:8042" });
  });

  test("has port 8042 where none is given", () => {
    expect(readConnectionOptions({ connection: { host: "localhost", apiPath: "/dicom-web" } }).origin.port).toBe(8_042);
  });

  test("is the far end's through a tunnel, and so is the name of the certificate", () => {
    const options = read({}, { tls: SECURE, tunnelFarEnd: { host: "archive.test.", port: 443 } });
    expect(options.origin).toMatchObject({ scheme: "https", host: "127.0.0.1", port: 8_042 });
    expect(options.address).toBe("https://archive.test:443/dicom-web");
    expect(options.tls).toMatchObject({ identity: "archive.test", rejectUnauthorized: true });
  });

  const PATHS = ["", "fhir", "/fhir/../x", "/fhir/.", "//x", "/a//b", "/a b", "/a%20b", "/a?b", "/a#b", "/a\\b", "/$x"];
  test.each(PATHS)("a base path %j is refused", (apiPath) => {
    expect(() => read({ apiPath })).toThrow(/^(?:Enter Base path|Base path starts with \/).*Nothing was sent\.$/);
  });
});

describe("each way to sign in", () => {
  test("sends what it says and nothing else", () => {
    expect(read()).toMatchObject({ signIn: { by: "nothing" }, secrets: [] });
    const basic = Buffer.from("ann:p:w").toString("base64");
    expect(read({ authMethod: "basic", user: "ann", password: "p:w" })).toMatchObject({
      signIn: { by: "header", authorization: `Basic ${basic}` },
      secrets: ["p:w", basic],
    });
    expect(read({ authMethod: "bearer", password: "abc.def" })).toMatchObject({
      signIn: { by: "header", authorization: "Bearer abc.def" },
      secrets: ["abc.def"],
    });
    const { address } = { address: addressOf(read({ ...OAUTH, oauthScope: "a/b.c a" }).signIn) };
    const header = Buffer.from("client:s%2Fecret").toString("base64");
    expect(address).toMatchObject({ path: "/token", scope: "a/b.c a", authorization: `Basic ${header}` });
  });

  test.each<[Fields, string]>([
    [{ user: "ann" }, "Choose how to sign in under Sign-in, or clear User and Password."],
    [{ password: "x" }, "Choose how to sign in under Sign-in, or clear User and Password."],
    [{ authMethod: "digest" }, "Sign-in is one of none, basic, bearer and oauth."],
    [{ authMethod: "basic", password: "x" }, "Enter User or client ID: this way to sign in needs it."],
    [{ authMethod: "basic", user: "ann" }, "Enter Password, token or client secret: this way to sign in needs it."],
    [{ authMethod: "basic", user: "a:b", password: "x" }, "must not hold a colon or a control character."],
    [{ authMethod: "basic", user: "ann", password: "a\nb" }, "must not hold a control character."],
    [{ authMethod: "bearer", user: "ann", password: "x" }, "A bearer token takes no User."],
    [{ authMethod: "bearer", password: "Bearer abc" }, 'without "Bearer" in front.'],
    [{ authMethod: "bearer", password: "a\r\nb" }, 'without "Bearer" in front.'],
    [
      { authMethod: "basic", user: "a", password: "b", tokenUrl: "https://x.test/t" },
      "Token address and Scopes belong to",
    ],
    [{ oauthScope: "a" }, "Token address and Scopes belong to"],
    [{ ...OAUTH, tokenUrl: "" }, "Enter Token address: where the client asks for tokens."],
    [{ ...OAUTH, oauthScope: "a  b" }, "Scopes are words of printable ASCII"],
    ...[
      "ftp://x.test/t",
      "https://x.test",
      "https://a@x.test/t",
      "https://x.test/t?a=1",
      "https://x.test/t#a",
      "/t",
    ].map((tokenUrl): [Fields, string] => [{ ...OAUTH, tokenUrl }, "Token address is one whole address such as"]),
  ])("%j is refused, and no value of it is repeated", (fields, sentence) => {
    expect(() => read(fields)).toThrow(sentence);
    expect(() => read(fields)).toThrow(/Nothing was sent\.$/);
  });
});

describe("the token address", () => {
  test("on the connection's own address goes its way, through a tunnel too", () => {
    const far = { tls: SECURE, tunnelFarEnd: { host: "archive.test", port: 443 } };
    const options = read({ ...OAUTH, tokenUrl: "https://archive.test/oauth2/token" }, far);
    expect(addressOf(options.signIn)).toMatchObject({
      origin: options.origin,
      tls: options.tls,
      path: "/oauth2/token",
    });
  });

  test("elsewhere is checked always, with the connection's authority and never its certificate", () => {
    const tls = { mode: "require", caCert: "CA", clientCert: "C", clientKey: "K" } as const;
    const { origin, tls: own } = addressOf(read({ ...OAUTH, tokenUrl: "https://login.test/t" }, { tls }).signIn);
    expect(origin).toMatchObject({ scheme: "https", host: "login.test", port: 443 });
    expect(own).toEqual({ rejectUnauthorized: true, ca: Buffer.from("CA"), identity: "login.test" });
  });

  test("without TLS on another machine needs the consent", () => {
    const fields = { ...OAUTH, tokenUrl: "http://login.test/t" };
    expect(() => read(fields)).toThrow("The client secret would go to the token address without TLS.");
    expect(addressOf(read({ ...fields, allowInsecureAuth: true }).signIn).tls).toBeNull();
    // A tunnel covers the archive and no other machine.
    const tunnelFarEnd = { host: "archive.test", port: 8_080 };
    expect(() => read(fields, { tunnelFarEnd })).toThrow(
      "The client secret would go to the token address without TLS.",
    );
  });
});

describe("without TLS", () => {
  const PLAINTEXT = "The studies would cross the network without TLS to a host that is not this machine.";
  test.each<[string, Fields]>([
    ["no sign-in", {}],
    ["a password", { authMethod: "basic", user: "a", password: "b" }],
  ])("another machine is refused, also with %s", (_what, fields) => {
    const remote = { ...fields, host: "archive.test" };
    expect(() => read(remote)).toThrow(PLAINTEXT);
    expect(() => read(remote, { tls: { mode: "disable" } })).toThrow(PLAINTEXT);
    expect(read({ ...remote, allowInsecureAuth: true }).tls).toBeNull();
    expect(read(remote, { tls: SECURE }).origin.scheme).toBe("https");
    expect(read(fields, { tunnelFarEnd: { host: "archive.test", port: 80 } }).tls).toBeNull();
  });
});

describe("TLS", () => {
  test("checks the certificate by its mode, and takes a pair of both or neither", () => {
    expect(read({}, { tls: { mode: "require" } }).tls?.rejectUnauthorized).toBe(false);
    expect(read({}, { tls: { mode: "verify-full", caCert: "CA" } }).tls).toMatchObject({ ca: Buffer.from("CA") });
    expect(() => read({}, { tls: { mode: "verify-full", clientCert: "C" } })).toThrow("give both or neither");
    expect(() => read({}, { tls: { mode: "nope" as "require" } })).toThrow("Invalid ssl.mode");
  });
});

describe("the dialog's own patterns", () => {
  const rules = manifest.engines[0]?.connection.fieldRules ?? [];
  const patternOf = (field: string) => {
    const rule = rules.find((each) => each.field === field);
    if (rule?.format === undefined) throw new Error(`no pattern of ${field}`);
    return { pattern: new RegExp(rule.format.pattern.source), sentence: rule.format.sentence };
  };
  const taken = (fields: Fields): boolean => {
    try {
      read(fields, { tls: SECURE });
      return true;
    } catch {
      return false;
    }
  };

  test.each<[string, readonly string[]]>([
    [
      "apiPath",
      ["/", "/dicom-web", "/dicom-web/", "/a/b.c", "/..", "/.a", "/a//b", "//", "a", "/a%20", "/a/./b", "/a/.b"],
    ],
    ["oauthScope", ["a", "a/b.c b", "a  b", 'a"b', "a\\b", "a ", "ü"]],
    [
      "tokenUrl",
      ["https://x.test/t", "http://[::1]:80/t", "https://x.test", "https://x.test/t?a", "https://a@b/t", "x"],
    ],
  ])("of %s takes what the package takes", (field, values) => {
    const { pattern } = patternOf(field);
    const fields = field === "apiPath" ? {} : { ...OAUTH, tokenUrl: "https://x.test/t" };
    for (const value of values)
      expect([value, pattern.test(value)]).toEqual([value, taken({ ...fields, [field]: value })]);
  });

  test("say what the package says", () => {
    expect(() => read({ apiPath: "x" })).toThrow(patternOf("apiPath").sentence);
    expect(() => read({ ...OAUTH, tokenUrl: "x" })).toThrow(patternOf("tokenUrl").sentence);
    expect(() => read({ ...OAUTH, oauthScope: "ü" })).toThrow(patternOf("oauthScope").sentence);
  });
});
