/**
 * What the connection's fields become, and what is refused before anything is sent: a text that can be no API key, a
 * key in the clear to another machine, and a tunnel that would carry one of two hosts only. No refusal repeats a value.
 */
import { describe, expect, test } from "bun:test";
import type { TlsSettings } from "@libredb/provider-sdk/calls";
import { type ConnectionInput, readConnectionOptions } from "../../src/connection-options";
import { ThethingsstackError } from "../../src/errors";
import { API_KEY } from "../helpers/api-key";

const VERIFIED: TlsSettings = { mode: "verify-system" };

function input(connection: Record<string, unknown> = {}, rest: Partial<ConnectionInput> = {}): ConnectionInput {
  return {
    connection: { host: "stack.example", port: 443, password: API_KEY, ...connection } as ConnectionInput["connection"],
    tls: VERIFIED,
    ...rest,
  };
}

function refusal(from: ConnectionInput): string {
  try {
    readConnectionOptions(from);
  } catch (error) {
    expect(error).toBeInstanceOf(ThethingsstackError);
    expect((error as ThethingsstackError).kind).toBe("config");
    return (error as Error).message;
  }
  throw new Error("nothing was refused");
}

describe("the endpoints", () => {
  test("one host serves every route, over TLS checked against its own name", () => {
    const { main, identity, headers, pathPrefix } = readConnectionOptions(input());
    expect(main.origin).toEqual({ scheme: "https", host: "stack.example", port: 443 });
    expect(main.tls).toEqual({ rejectUnauthorized: true, identity: "stack.example" });
    expect(identity).toBe(main);
    expect(headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(pathPrefix).toBe("");
  });

  test("the port is 443 where none is given", () => {
    expect(readConnectionOptions(input({ port: undefined })).main.origin.port).toBe(443);
  });

  test("an Identity Server host shares the port and the SSL mode and is checked against its own name", () => {
    const { main, identity } = readConnectionOptions(input({ identityServerHost: "eu1.stack.example", port: 8885 }));
    expect(main.origin.host).toBe("stack.example");
    expect(identity.origin).toEqual({ scheme: "https", host: "eu1.stack.example", port: 8885 });
    expect(identity.tls?.identity).toBe("eu1.stack.example");
  });

  test("an Identity Server host equal to Host is the one endpoint", () => {
    const { main, identity } = readConnectionOptions(input({ identityServerHost: "Stack.Example" }));
    expect(identity).toBe(main);
  });

  test("under a tunnel the certificate is checked against the far end, never the local forward", () => {
    const { main } = readConnectionOptions(
      input({ host: "127.0.0.1", port: 40000 }, { tunnelFarEnd: { host: "stack.example", port: 443 } }),
    );
    expect(main.origin.host).toBe("127.0.0.1");
    expect(main.tls?.identity).toBe("stack.example");
  });

  test("a tunnel beside a second host is refused: one tunnel carries one address", () => {
    const tunnelled = { tunnelFarEnd: { host: "stack.example", port: 443 } };
    expect(refusal(input({ identityServerHost: "eu1.stack.example" }, tunnelled))).toContain(
      "One SSH tunnel carries one address",
    );
  });

  test("a host that is no host is refused without its text", () => {
    expect(refusal(input({ host: "stack.example/console" }))).toBe(
      "Invalid host: expected a hostname, an IPv4 address or an IPv6 address",
    );
    const second = refusal(input({ identityServerHost: "https://eu1.example" }));
    expect(second).toStartWith("Identity Server host: ");
    expect(second).not.toContain("eu1");
  });
});

describe("the API key", () => {
  test("only what can be no key is refused, and the refusal shows the documented form and never the text", () => {
    for (const [value, says] of [
      ["", "An API key is required"],
      [undefined, "An API key is required"],
      ["   ", "white space"],
      ["NNSXS.abc def", "white space"],
      ["NNSXS.abc\n", "white space"],
      [`Bearer ${API_KEY}`, 'starts with "Bearer"'],
      [`bearer ${API_KEY}`, 'starts with "Bearer"'],
      ["NNSXS.\u00e9t\u00e9", "outside visible ASCII"],
      ["NNSXS\u0000", "outside visible ASCII"],
    ] as const) {
      const message = refusal(input({ password: value }));
      expect(message).toContain(says);
      expect(message).toContain("NNSXS.<key id>.<secret>");
      expect(message).not.toContain(API_KEY);
      expect(message).not.toContain("abc");
    }
  });

  test("a key of another form is taken, so a later release's keys can be used, and is told apart", () => {
    const other = readConnectionOptions(input({ password: "another-form-of-key" }));
    expect(other.headers.authorization).toBe("Bearer another-form-of-key");
    expect(other.keyHasDocumentedForm).toBe(false);
    expect(readConnectionOptions(input()).keyHasDocumentedForm).toBe(true);
  });

  test("the forms an answer is searched for hold the key and its secret part", () => {
    const { secretForms } = readConnectionOptions(input());
    expect(secretForms).toContain(API_KEY);
    expect(secretForms).toContain(API_KEY.split(".")[2] as string);
    expect(readConnectionOptions(input({ password: "another" })).secretForms).toContain("another");
  });
});

describe("a key without TLS", () => {
  const plain = (connection: Record<string, unknown>, rest: Partial<ConnectionInput> = {}) =>
    input(connection, { tls: { mode: "disable" }, ...rest });

  test("is refused to another machine, with the ways on", () => {
    const message = refusal(plain({ host: "stack.example" }));
    expect(message).toContain("without TLS");
    expect(message).toContain("Send the API key without TLS");
    expect(message).not.toContain(API_KEY);
    expect(refusal(input({}, { tls: undefined }))).toBe(message);
  });

  test("is sent to this machine, through a tunnel and with consent", () => {
    expect(readConnectionOptions(plain({ host: "localhost" })).main.origin.scheme).toBe("http");
    expect(readConnectionOptions(plain({ allowInsecureAuth: true })).main.tls).toBeNull();
    const tunnelled = plain({ host: "127.0.0.1" }, { tunnelFarEnd: { host: "stack.example", port: 1885 } });
    expect(readConnectionOptions(tunnelled).main.origin.scheme).toBe("http");
  });

  test("is refused when the second host alone is another machine", () => {
    expect(refusal(plain({ host: "localhost", identityServerHost: "eu1.stack.example" }))).toContain("without TLS");
  });
});

describe("the path prefix", () => {
  test("is a plain path, and one trailing slash is dropped", () => {
    expect(readConnectionOptions(input({ apiPath: "/lora/stack/" })).pathPrefix).toBe("/lora/stack");
    expect(readConnectionOptions(input({ apiPath: "/" })).pathPrefix).toBe("");
  });

  test.each(["lora", "/a//b", "/a/../b", "/a?b", "/a%2fb", "/a#b", "/a b"])("%j is refused", (apiPath) => {
    expect(refusal(input({ apiPath }))).toStartWith("Path prefix must");
  });

  test("a prefix that repeats the API's own path is refused in words", () => {
    expect(refusal(input({ apiPath: "/api/v3" }))).toContain("adds /api/v3 itself");
  });
});

describe("the SSL mode", () => {
  test("require encrypts without a check, and every verify mode checks", () => {
    const verifies = (mode: string) => readConnectionOptions(input({}, { tls: { mode } as TlsSettings })).main.tls;
    expect(verifies("require")?.rejectUnauthorized).toBe(false);
    for (const mode of ["verify-system", "verify-ca", "verify-full"]) {
      expect(verifies(mode)?.rejectUnauthorized).toBe(true);
    }
  });

  test("a stored check setting decides over the mode, for both hosts", () => {
    for (const [mode, rejectUnauthorized] of [
      ["require", true],
      ["verify-full", false],
    ] as const) {
      const fields = { identityServerHost: "eu1.example" };
      const { main, identity } = readConnectionOptions(input(fields, { tls: { mode, rejectUnauthorized } }));
      expect([main.tls?.rejectUnauthorized, identity.tls?.rejectUnauthorized]).toEqual([
        rejectUnauthorized,
        rejectUnauthorized,
      ]);
    }
  });

  test("an unknown mode and half a client pair are refused, never naming the material", () => {
    expect(refusal(input({}, { tls: { mode: "maybe" } as unknown as TlsSettings }))).toContain("Invalid ssl.mode");
    const half = refusal(input({}, { tls: { mode: "verify-ca", clientCert: "PEM-TEXT" } }));
    expect(half).toContain("give both or neither");
    expect(half).not.toContain("PEM-TEXT");
  });

  test("the authority and the client pair reach both hosts' transports", () => {
    const tls: TlsSettings = { mode: "verify-ca", caCert: "CA", clientCert: "CERT", clientKey: "KEY" };
    const { main, identity } = readConnectionOptions(input({ identityServerHost: "eu1.example" }, { tls }));
    for (const end of [main, identity]) {
      expect(String(end.tls?.ca)).toBe("CA");
      expect(String(end.tls?.cert)).toBe("CERT");
      expect(String(end.tls?.key)).toBe("KEY");
    }
  });
});
