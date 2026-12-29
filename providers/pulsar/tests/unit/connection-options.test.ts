/** The fields of a connection: each way to sign in, what is refused before anything is dialled, and in which words. */
import { describe, expect, test } from "bun:test";
import { type ConnectionInput, readConnectionOptions } from "../../src/connection-options";
import { PulsarError } from "../../src/errors";
import { TOKEN } from "../helpers/credentials";

const read = (connection: Record<string, unknown>, more: Omit<ConnectionInput, "connection"> = {}) =>
  readConnectionOptions({ connection: { host: "localhost", ...connection } as never, ...more });

function refusal(connection: Record<string, unknown>, more: Omit<ConnectionInput, "connection"> = {}): string {
  try {
    read(connection, more);
  } catch (error) {
    if (error instanceof PulsarError && error.kind === "config") return error.message;
    throw error;
  }
  throw new Error("expected a refusal");
}

test("without a field but Host it dials 8080 and signs in with nothing", () => {
  expect(read({})).toEqual({
    origin: { scheme: "http", host: "localhost", port: 8080 },
    tls: null,
    authorization: undefined,
    secrets: [],
    signsIn: false,
    tenant: undefined,
    namespace: undefined,
  });
});

describe("the sign-in", () => {
  test("is a token by itself, and a password where there is a user", () => {
    expect(read({ password: TOKEN })).toMatchObject({
      authorization: `Bearer ${TOKEN}`,
      secrets: [TOKEN],
      signsIn: true,
    });
    const both = Buffer.from("reader:pass:word").toString("base64");
    expect(read({ user: "reader", password: "pass:word" })).toMatchObject({
      authorization: `Basic ${both}`,
      secrets: ["pass:word", both],
    });
  });

  test("takes no token with the word before it", () => {
    for (const before of ["token:", "Token:", "Bearer ", "bearer "]) {
      expect(refusal({ password: `${before}${TOKEN}` })).toBe(
        "Paste the token alone, without token: or Bearer before it. Nothing was sent.",
      );
    }
    // A password may start as it likes.
    expect(read({ user: "a", password: "token:x" }).signsIn).toBe(true);
  });

  test.each([
    [{ password: "a b" }, "Token or password must hold"],
    [{ password: "a\r\nX-Evil: 1" }, "Token or password must hold"],
    [{ password: "é" }, "Token or password must hold"],
    [{ password: "x".repeat(6_001) }, "Token or password must hold"],
    [{ user: "a:b", password: "x" }, "User must hold"],
    [{ user: "a b", password: "x" }, "User must hold"],
    [{ user: "x".repeat(257), password: "x" }, "User must hold"],
    [{ user: "a" }, "User needs a password."],
  ])("%j is refused", (connection, sentence) => {
    const said = refusal(connection);
    expect(said).toStartWith(sentence);
    expect(said).toEndWith("Nothing was sent.");
  });

  test("crosses no network in the clear without a word of the user's", () => {
    const away = { host: "pulsar.example", password: TOKEN };
    expect(refusal(away)).toStartWith("The token or password would cross the network without TLS");
    expect(refusal({ ...away, user: "a" })).toStartWith("The token or password would cross");
    expect(read({ ...away, allowInsecureAuth: true }).origin.scheme).toBe("http");
    for (const consent of ["false", "true", 1]) {
      expect(refusal({ ...away, allowInsecureAuth: consent })).toStartWith("The token or password would cross");
    }
    expect(read(away, { tls: { mode: "require" } as never }).origin.scheme).toBe("https");
    expect(
      read({ ...away, host: "127.0.0.1" }, { tunnelFarEnd: { host: "pulsar.example", port: 8080 } }),
    ).toBeDefined();
    expect(read({ host: "pulsar.example" }).signsIn).toBe(false);
  });

  test("may be a client certificate", () => {
    const tls = { mode: "verify-full", clientCert: "CERT", clientKey: "KEY" } as never;
    expect(read({}, { tls })).toMatchObject({ signsIn: true, authorization: undefined });
    expect(refusal({}, { tls: { mode: "require", clientCert: "CERT" } as never })).toContain("give both or neither");
  });
});

describe("the tenant and the namespace", () => {
  test("are taken as they are, the namespace with its tenant alone", () => {
    expect(read({ database: "acme", schema: "shop" })).toMatchObject({ tenant: "acme", namespace: "shop" });
    expect(read({ database: "acme" })).toMatchObject({ tenant: "acme", namespace: undefined });
    expect(refusal({ schema: "shop" })).toBe("Namespace needs the tenant it is in. Fill in Tenant. Nothing was sent.");
  });

  test.each([
    [{ database: "a/b" }, "Tenant takes"],
    [{ database: ".." }, "Tenant takes"],
    [{ database: "acme", schema: "acme/shop" }, "Namespace takes"],
    [{ database: "acme", schema: "." }, "Namespace takes"],
  ])("%j is refused", (connection, sentence) => {
    expect(refusal(connection)).toStartWith(sentence);
  });
});

describe("TLS", () => {
  test("checks the certificate as its mode says, against the host the connection is for", () => {
    const tls = (mode: string) => read({}, { tls: { mode } as never }).tls;
    expect(tls("disable")).toBeNull();
    expect(tls("require")).toEqual({ rejectUnauthorized: false, identity: "localhost" });
    for (const mode of ["verify-system", "verify-ca", "verify-full"]) {
      expect(tls(mode)).toEqual({ rejectUnauthorized: true, identity: "localhost" });
    }
    const far = {
      tls: { mode: "verify-full", caCert: "CA" } as never,
      tunnelFarEnd: { host: "far.example.", port: 1 },
    };
    expect(read({}, far).tls).toEqual({ rejectUnauthorized: true, identity: "far.example", ca: Buffer.from("CA") });
    expect(refusal({}, { tls: { mode: "MARKER" } as never })).not.toContain("MARKER");
  });
});

test("no refusal repeats what was typed", () => {
  const marked = "MARKER é";
  for (const connection of [
    { host: marked },
    { port: marked },
    { user: marked, password: "x" },
    { password: marked },
    { user: "a", password: marked },
    { database: marked },
    { database: "a", schema: marked },
    { schema: "MARKER" },
  ]) {
    expect(refusal(connection), JSON.stringify(connection)).not.toContain("MARKER");
  }
});
