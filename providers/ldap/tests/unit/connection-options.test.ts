import { describe, expect, test } from "bun:test";
import type { ConnectionFieldValues } from "@libredb/provider-sdk/calls";
import { type ConnectionInput, readConnectionOptions } from "../../src/connection-options";
import { LdapError } from "../../src/errors";
import { PASSWORD, SIGN_IN, USER } from "../helpers/line";

const read = (connection: Record<string, unknown>, more: Omit<ConnectionInput, "connection"> = {}) =>
  readConnectionOptions({ connection: { host: "localhost", ...connection } as ConnectionFieldValues, ...more });
const ssl = (mode: string, more = {}) => ({ tls: { mode, ...more } as never });
const PAIR = { clientCert: "CERT", clientKey: "KEY" };

function refusal(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    expect(error).toBeInstanceOf(LdapError);
    expect((error as LdapError).kind).toBe("config");
    expect((error as Error).message).not.toMatch(/hunter22|uid=reader/);
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
}

describe("the address", () => {
  test("is Host and Port, 389 where none is given", () => {
    expect(read(SIGN_IN)).toMatchObject({ host: "localhost", port: 389, display: "localhost:389", tls: null });
    expect(read({ ...SIGN_IN, port: "636" }).port).toBe(636);
    expect(read({ ...SIGN_IN, host: "::1" })).toMatchObject({ host: "::1", display: "[::1]:389" });
  });

  test.each(["ldap://host", "ldaps://host:636", "LDAP://user:hunter22@host/dc=x"])("takes no protocol: %s", (host) => {
    expect(refusal(() => read({ ...SIGN_IN, host }))).toBe(
      "Host takes the name alone. Choose the protocol under SSL / TLS. Nothing was sent.",
    );
  });

  test("is one server, has no path and is a host", () => {
    for (const host of ["a,b", "a b", "a:389,b:389"]) {
      expect(refusal(() => read({ ...SIGN_IN, host }))).toBe("Host takes one server and not a list. Nothing was sent.");
    }
    expect(refusal(() => read({ ...SIGN_IN, host: "a/dc=x" }))).toContain("Host takes no path.");
    for (const host of ["", "http://user:hunter22@host", undefined, 7]) refusal(() => read({ ...SIGN_IN, host }));
    for (const port of [0, 65_536, "x"]) refusal(() => read({ ...SIGN_IN, port }));
  });
});

describe("the sign-in", () => {
  test("is a user and a password unless another is chosen", () => {
    for (const signIn of [undefined, "", "simple"]) {
      expect(read({ ...SIGN_IN, signIn }).signIn).toEqual({ kind: "simple", ...SIGN_IN });
    }
    expect(read({ signIn: "anonymous" }).signIn).toEqual({ kind: "anonymous" });
    expect(read({ signIn: "certificate" }, ssl("require", PAIR)).signIn).toEqual({ kind: "certificate" });
    for (const user of ["reader@example.test", "EXAMPLE\\reader"]) {
      expect(read({ ...SIGN_IN, user }).signIn).toMatchObject({ user });
    }
  });

  // Security: a user without a password would be taken for a success by some servers, as somebody without a name.
  test.each([
    [{}, {}, "Sign-in Simple needs a User and a Password. Choose Anonymous to connect without them."],
    [{ user: USER }, {}, "User needs a Password."],
    [{ password: PASSWORD }, {}, "Password needs a User."],
    [{ signIn: "anonymous", user: USER }, {}, "Sign-in Anonymous takes no User and no Password."],
    [{ signIn: "anonymous", password: PASSWORD }, {}, "Sign-in Anonymous takes no User and no Password."],
    [{ signIn: "certificate" }, {}, "Sign-in Client certificate needs an SSL mode and a client certificate"],
    [
      { signIn: "certificate" },
      ssl("require"),
      "Sign-in Client certificate needs an SSL mode and a client certificate",
    ],
    [{ signIn: "certificate" }, ssl("disable", PAIR), "Sign-in Client certificate needs an SSL mode"],
    [{ signIn: "certificate", user: USER }, ssl("require", PAIR), "Sign-in Client certificate takes no User"],
    [{ ...SIGN_IN, signIn: "kerberos" }, {}, "Sign-in is simple, certificate or anonymous."],
    [{ ...SIGN_IN, tlsStart: "starttls" }, {}, "StartTLS needs an SSL mode."],
    [{ ...SIGN_IN, tlsStart: "starttls" }, ssl("disable"), "StartTLS needs an SSL mode."],
    [{ ...SIGN_IN, tlsStart: "later" }, ssl("require"), "TLS starts is connect or starttls."],
  ])("%j with %j is refused", (connection, more, sentence) => {
    const message = refusal(() => read(connection, more as never));
    expect(message).toStartWith(sentence);
    expect(message).toEndWith("Nothing was sent.");
  });

  test("holds no control character and no more than 1,024 bytes in a field", () => {
    for (const [label, name] of [
      ["User", "user"],
      ["Password", "password"],
    ] as const) {
      for (const mark of ["\0", "\n", "\x7f", "\u0085"]) {
        expect(refusal(() => read({ ...SIGN_IN, [name]: `a${mark}b` }))).toBe(
          `${label} holds a control character. Nothing was sent.`,
        );
      }
      expect(read({ ...SIGN_IN, [name]: "\u00fc".repeat(512) }).signIn.kind).toBe("simple");
      expect(refusal(() => read({ ...SIGN_IN, [name]: "\u00fc".repeat(513) }))).toBe(
        `${label} takes at most 1,024 bytes. Nothing was sent.`,
      );
    }
  });

  // Security: a password leaves for another machine only under TLS, through a tunnel or with the user's word.
  test("does not leave in the clear unless the user says so", () => {
    const CLEAR = "The password would cross the network without TLS to a host that is not this machine.";
    const far = { host: "ldap.example.test", ...SIGN_IN };
    for (const refused of [far, { ...far, allowInsecureAuth: "true" }, { ...far, allowInsecureAuth: false }]) {
      expect(refusal(() => read(refused))).toStartWith(CLEAR);
      expect(refusal(() => read(refused, ssl("disable")))).toStartWith(CLEAR);
    }
    for (const host of ["localhost.example.test", "128.0.0.1", "::2", "0.0.0.0"]) {
      expect(refusal(() => read({ ...SIGN_IN, host }))).toStartWith(CLEAR);
    }
    for (const host of ["localhost", "127.0.0.1", "127.9.9.9", "::1"]) expect(read({ ...SIGN_IN, host })).toBeDefined();
    expect(read({ ...far, allowInsecureAuth: true })).toBeDefined();
    expect(read(far, ssl("require"))).toBeDefined();
    expect(read({ ...far, tlsStart: "starttls" }, ssl("require")).startsTls).toBeTrue();
    const tunnelFarEnd = { host: "ldap.example.test", port: 389 };
    expect(read({ ...SIGN_IN, host: "127.0.0.1" }, { tunnelFarEnd })).toBeDefined();
    expect(read({ host: "ldap.example.test", signIn: "anonymous" })).toBeDefined();
  });

  test("keeps the password alone for what a server's text is searched for", () => {
    const { secretForms } = read(SIGN_IN);
    expect(secretForms).toContain(PASSWORD);
    expect(secretForms).not.toContain(USER);
    expect(read({ signIn: "anonymous" }).secretForms).toEqual([]);
  });
});

describe("the Base DN", () => {
  test("is read as a name, and empty is the server's own", () => {
    expect(read({ ...SIGN_IN, database: " dc=example,dc=test " }).baseDn).toBe("dc=example,dc=test");
    for (const database of [undefined, "", "  "]) expect(read({ ...SIGN_IN, database }).baseDn).toBeUndefined();
  });

  test("that is none is refused with its place", () => {
    expect(refusal(() => read({ ...SIGN_IN, database: "dc=example,test" }))).toStartWith(
      "Base DN is no DN at character 12.",
    );
  });
});

describe("TLS", () => {
  test("is what the SSL mode says, and is checked against the host the connection is for", () => {
    const of = (mode: string, more = {}) =>
      read({ ...SIGN_IN, host: "ldap.example.test", allowInsecureAuth: true }, ssl(mode, more)).tls;
    expect(of("disable")).toBeNull();
    expect(of("require")).toEqual({ rejectUnauthorized: false, identity: "ldap.example.test" });
    for (const mode of ["verify-system", "verify-ca", "verify-full"]) {
      expect(of(mode, { caCert: "CA", ...PAIR })).toEqual({
        rejectUnauthorized: true,
        identity: "ldap.example.test",
        ca: Buffer.from("CA"),
        cert: Buffer.from("CERT"),
        key: Buffer.from("KEY"),
      });
    }
    const tunnelFarEnd = { host: "Far.example.test.", port: 636 };
    expect(read({ ...SIGN_IN, host: "127.0.0.1" }, { tunnelFarEnd, ...ssl("verify-full") }).tls?.identity).toBe(
      "far.example.test",
    );
  });

  test("is refused in a mode there is not, or with half of a client certificate", () => {
    for (const mode of ["prefer", "constructor"]) {
      expect(refusal(() => read(SIGN_IN, ssl(mode)))).toContain("ssl.mode");
    }
    expect(refusal(() => read(SIGN_IN, ssl("require", { clientCert: "C" })))).toContain("both or neither");
  });
});
