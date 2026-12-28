/** What an open's fields become, and every connection refused before a channel exists. */
import { describe, expect, test } from "bun:test";
import type { OpenContext } from "@libredb/provider-sdk/calls";
import { readConnectionOptions } from "../../src/connection-options";
import { NO_EGRESS_SERVICE } from "../../src/egress";
import { GnmiFailure } from "../../src/errors";
import { type Opening, openContext } from "../helpers/served";

const LOCAL = { host: "127.0.0.1" };
const REMOTE = { host: "switch1.example" };

const read = (connection: Record<string, unknown>, opening: Opening = {}) =>
  readConnectionOptions(openContext(connection, opening));

function refusal(connection: Record<string, unknown>, opening: Opening = {}): string {
  try {
    read(connection, opening);
  } catch (error) {
    expect(error).toBeInstanceOf(GnmiFailure);
    expect((error as GnmiFailure).kind).toBe("config");
    return (error as Error).message;
  }
  throw new Error("the connection was taken");
}

const verified: OpenContext["tls"] = { mode: "verify-system" } as OpenContext["tls"];

describe("the fields", () => {
  test("the port is 9339 unless one is given, and no user sends no metadata", () => {
    expect(read(LOCAL)).toMatchObject({ target: "dns:127.0.0.1:9339", endpoint: "127.0.0.1:9339", metadata: {} });
    expect(read({ host: "::1", port: 57400 }).target).toBe("dns:[::1]:57400");
  });

  test("the user name and the password go into each call's metadata", () => {
    const options = read({ ...LOCAL, user: "reader", password: "pw one" });
    expect(options.metadata).toEqual({ username: "reader", password: "pw one" });
    expect(options.secretForms).toContain("pw one");
    expect(read({ ...LOCAL, user: "reader" }).metadata).toEqual({ username: "reader", password: "" });
  });

  test("Path origin and Target name are trimmed and empty by default", () => {
    expect(read(LOCAL)).toMatchObject({ pathOrigin: "", prefixTarget: "" });
    expect(read({ ...LOCAL, pathOrigin: " openconfig ", prefixTarget: " leaf 1 " })).toMatchObject({
      pathOrigin: "openconfig",
      prefixTarget: "leaf 1",
    });
  });

  test.each([
    ["no host", {}, "host"],
    ["a scheme", { host: "https://switch1" }, "host"],
    ["a port in the host", { host: "switch1:9339" }, "host"],
    ["a bad port", { ...LOCAL, port: 70_000 }, "port"],
    ["a password alone", { ...LOCAL, password: "secret-1" }, "a password and no user"],
    [
      "a password gRPC cannot carry",
      { ...LOCAL, user: "a", password: "p\u00e4ss-secret" },
      "password holds a character",
    ],
    ["a user that is no text", { ...LOCAL, user: 1 }, "user must be text"],
    ["a bad origin", { ...LOCAL, pathOrigin: "open config" }, "Path origin is refused"],
    ["the cli origin", { ...LOCAL, pathOrigin: "openconfig_cli" }, "command-line text"],
    ["a control character in the target name", { ...LOCAL, prefixTarget: "a\nb" }, "Target name"],
    ["a consent that is no boolean", { ...LOCAL, allowInsecureAuth: "yes" }, "allowInsecureAuth must be true or false"],
  ])("%s is refused, never with the value of a secret", (_case, connection, words) => {
    const message = refusal(connection);
    expect(message.toLowerCase()).toContain(words.toLowerCase());
    expect(message).not.toContain("secret");
  });

  test("a call without the egress service is refused", () => {
    expect(refusal(LOCAL, { socketEgress: null })).toBe(NO_EGRESS_SERVICE);
  });
});

describe("a connection without TLS", () => {
  test("is refused to another machine, with a password or without one", () => {
    for (const connection of [REMOTE, { ...REMOTE, user: "a", password: "b" }]) {
      const message = refusal(connection);
      expect(message).toStartWith("This connection has no TLS");
      expect(message).not.toContain("switch1");
    }
  });

  test.each(["127.0.0.1", "127.9.9.9", "localhost", "::1"])("goes to this machine: %s", (host) => {
    expect(read({ host })).toMatchObject({ plaintextByConsent: false });
  });

  test("goes elsewhere by consent, and says so, or through a tunnel", () => {
    expect(read({ ...REMOTE, allowInsecureAuth: true }).plaintextByConsent).toBe(true);
    const tunnelled = read(
      { host: "127.0.0.1", port: 40_000 },
      { tunnelFarEnd: { host: "switch1.example", port: 9339 } },
    );
    expect(tunnelled).toMatchObject({
      target: "dns:127.0.0.1:40000",
      endpoint: "switch1.example:9339",
      plaintextByConsent: false,
    });
  });

  test("a name that only looks like this machine is not it", () => {
    for (const host of ["localhost.example", "127.0.0.1.example"]) {
      expect(refusal({ host })).toStartWith("This connection has no TLS");
    }
  });
});

describe("a connection with TLS", () => {
  test("is verified by the host's name, or by the far end's under a tunnel", () => {
    expect(read(REMOTE, { tls: verified }).tls).toMatchObject({ verify: true, identity: "switch1.example" });
    const far = { host: "switch1.example", port: 9339 };
    expect(read({ host: "127.0.0.1", port: 40_000 }, { tls: verified, tunnelFarEnd: far }).tls).toMatchObject({
      identity: "switch1.example",
      serverNameOverride: "switch1.example",
    });
  });

  test("sends no address as a server name", () => {
    expect(read({ host: "192.0.2.1" }, { tls: verified }).tls).toMatchObject({
      identity: "192.0.2.1",
      serverNameOverride: "gnmi.invalid",
    });
  });

  test("the mode require checks no certificate", () => {
    expect(read(REMOTE, { tls: { mode: "require" } as OpenContext["tls"] }).tls).toMatchObject({ verify: false });
  });
});
