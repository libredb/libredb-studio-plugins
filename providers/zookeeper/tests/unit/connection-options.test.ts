import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ConnectionFieldValues } from "@libredb/provider-sdk/calls";
import { type ConnectionInput, readConnectionOptions } from "../../src/connection-options";
import { ZookeeperError } from "../../src/errors";
import { makeTlsMaterial } from "../helpers/tls-material";

const read = (connection: Record<string, unknown>, more: Omit<ConnectionInput, "connection"> = {}) =>
  readConnectionOptions({ connection: { host: "localhost", ...connection } as ConnectionFieldValues, ...more });

function refusal(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    expect(error).toBeInstanceOf(ZookeeperError);
    expect((error as ZookeeperError).kind).toBe("config");
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
}

const PASSWORD = "a-password-of-a-test";
const CLEAR =
  "The sign-in would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Sign in without TLS. Nothing was sent.";

describe("the address", () => {
  test("is Host and Port, 2181 where none is given", () => {
    expect(read({})).toMatchObject({ host: "localhost", port: 2181, display: "localhost:2181", tls: null });
    expect(read({ port: "2281" }).port).toBe(2281);
    expect(read({ host: "::1" })).toMatchObject({ host: "::1", display: "[::1]:2181" });
  });

  test("is one server and not a list, and has no path", () => {
    for (const host of ["zk1,zk2", "zk1:2181,zk2:2181", "zk1,zk2/chroot"]) {
      expect(refusal(() => read({ host }))).toBe(
        "Host takes one server and not a list. Give the address of one member of the ensemble. Nothing was sent.",
      );
    }
    expect(refusal(() => read({ host: "zk1/chroot" }))).toBe(
      "Host takes no path. Write the whole path of a node in the command. Nothing was sent.",
    );
  });

  test("is refused where it is no host, a pasted address with a sign-in among them, without its words", () => {
    for (const host of ["zk://user:hunter22@host:2181", "tls://host", "", "a b", "host/hunter22", undefined, 7]) {
      expect(refusal(() => read({ host }))).not.toMatch(/hunter22|user:/);
    }
    expect(refusal(() => read({ port: 0 }))).toBeString();
    expect(refusal(() => read({ port: 65_536 }))).toBeString();
  });
});

describe("the sign-in", () => {
  test("is Digest unless SASL is chosen, or none", () => {
    expect(read({}).signIn).toBeUndefined();
    expect(read({ signIn: "sasl" }).signIn).toBeUndefined();
    const pair = { user: "u", password: PASSWORD };
    for (const signIn of [undefined, "", "digest"]) {
      expect(read({ ...pair, signIn }).signIn).toEqual({ mechanism: "digest", ...pair });
    }
    expect(read({ ...pair, signIn: "sasl" }).signIn).toEqual({ mechanism: "sasl", ...pair });
    expect(refusal(() => read({ ...pair, signIn: "kerberos" }))).toBe("Sign-in is digest or sasl. Nothing was sent.");
  });

  test("is refused where it is half of one", () => {
    expect(refusal(() => read({ user: "u" }))).toBe("User needs a Password. Nothing was sent.");
    expect(refusal(() => read({ password: PASSWORD }))).toBe("Password needs a User. Nothing was sent.");
  });

  test("is refused where the server would read another one, or cannot", () => {
    const colon = { user: "a:b", password: PASSWORD };
    expect(refusal(() => read(colon))).toBe("A User of Digest holds no colon. Nothing was sent.");
    expect(read({ ...colon, signIn: "sasl" }).signIn?.user).toBe("a:b");
    for (const [label, name] of [
      ["User", "user"],
      ["Password", "password"],
    ] as const) {
      const pair = { user: "u", password: "p" };
      for (const mark of ["\0", "\n", "\x7f", "\u0085"]) {
        expect(refusal(() => read({ ...pair, [name]: `a${mark}b` }))).toBe(
          `${label} holds a control character. Nothing was sent.`,
        );
      }
      expect(refusal(() => read({ ...pair, [name]: "\u00fc".repeat(513) }))).toBe(
        `${label} takes at most 1,024 bytes. Nothing was sent.`,
      );
      expect(read({ ...pair, [name]: "\u00fc".repeat(512) }).signIn).toBeDefined();
    }
  });

  test("has every secret of it among the forms a server's text is searched for", () => {
    const { secretForms } = read({ user: "u", password: PASSWORD });
    const hash = createHash("sha1").update(`u:${PASSWORD}`).digest("base64");
    expect(secretForms).toEqual(expect.arrayContaining([PASSWORD, `u:${PASSWORD}`, hash]));
    expect(secretForms).not.toContain("u");
    expect(read({}).secretForms).toEqual([]);
  });

  test("leaves only for this machine, over TLS, through a tunnel or with the user's word", () => {
    for (const signIn of ["digest", "sasl"]) {
      const form = { user: "u", password: PASSWORD, signIn };
      const far = { host: "zk.example.com", ...form };
      expect(refusal(() => read(far))).toBe(CLEAR);
      expect(refusal(() => read(far, { tls: { mode: "disable" } as never }))).toBe(CLEAR);
      expect(refusal(() => read({ ...far, allowInsecureAuth: "true" }))).toBe(CLEAR);
      expect(read({ ...far, allowInsecureAuth: true }).signIn).toBeDefined();
      expect(read(far, { tls: { mode: "require" } as never }).signIn).toBeDefined();
      const tunnel = { tunnelFarEnd: { host: "zk.example.com", port: 2181 } };
      expect(read({ ...form, host: "127.0.0.1" }, tunnel).signIn).toBeDefined();
      for (const host of ["localhost", "127.0.0.1", "127.9.9.9", "::1"]) {
        expect(read({ ...form, host }).signIn).toBeDefined();
      }
      for (const host of ["localhost.example.com", "128.0.0.1", "10.0.0.1", "::2", "0.0.0.0"]) {
        expect(refusal(() => read({ ...form, host }))).toBe(CLEAR);
      }
    }
    expect(read({ host: "zk.example.com" }).signIn).toBeUndefined();
  });
});

describe("TLS", () => {
  test("is what the SSL mode says, and is checked against the host the connection is for", () => {
    const of = (mode: string, more = {}) => read({ host: "zk.example.com" }, { tls: { mode, ...more } as never }).tls;
    expect(of("disable")).toBeNull();
    expect(of("require")).toEqual({ rejectUnauthorized: false, identity: "zk.example.com" });
    for (const mode of ["verify-system", "verify-ca", "verify-full"]) {
      expect(of(mode)).toEqual({ rejectUnauthorized: true, identity: "zk.example.com" });
    }
    const { ca, server } = makeTlsMaterial();
    expect(of("verify-full", { caCert: ca, clientCert: server.cert, clientKey: server.key })).toEqual({
      rejectUnauthorized: true,
      identity: "zk.example.com",
      ca: Buffer.from(ca),
      cert: Buffer.from(server.cert),
      key: Buffer.from(server.key),
    });
    const far = { tunnelFarEnd: { host: "Far.example.com.", port: 2181 }, tls: { mode: "verify-full" } as never };
    expect(read({ host: "127.0.0.1" }, far).tls?.identity).toBe("far.example.com");
    expect(read({ host: "::1" }, { tls: { mode: "require" } as never }).tls?.identity).toBe("::1");
  });

  test("is refused in a mode there is not, or with half of a client certificate", () => {
    expect(refusal(() => read({}, { tls: { mode: "prefer" } as never }))).toContain("ssl.mode");
    expect(refusal(() => read({}, { tls: { mode: "require", clientCert: "C" } as never }))).toContain(
      "both or neither",
    );
    expect(refusal(() => read({}, { tls: { mode: "constructor" } as never }))).toContain("ssl.mode");
  });
});
