/**
 * The plaintext rule: a password over no TLS is refused unless the host is this machine, an SSH tunnel carries the
 * connection, or the reader ticked "Send the password without TLS". The loopback check is the package's copy of
 * Studio's, read without node:net (`plaintext.ts`), and a host in any loopback spelling is this machine.
 */
import { describe, expect, test } from "bun:test";
import { isLoopbackHost, plaintextRefused } from "../../src/plaintext";

describe("the plaintext rule", () => {
  test("a password over no TLS to a host that is not this machine is refused unless the reader consented", () => {
    const facts = { host: "db.example", tunnelled: false, tls: false, hasPassword: true, consented: false };
    expect(plaintextRefused(facts)).toBe(true);
    expect(plaintextRefused({ ...facts, consented: true })).toBe(false);
    expect(plaintextRefused({ ...facts, tls: true })).toBe(false);
    expect(plaintextRefused({ ...facts, tunnelled: true })).toBe(false);
    expect(plaintextRefused({ ...facts, hasPassword: false })).toBe(false);
  });

  test("a loopback host in any spelling may carry the password in the clear", () => {
    for (const host of [
      "localhost",
      "LocalHost",
      "127.0.0.1",
      "127.255.255.254",
      "::1",
      "[::1]",
      "0:0:0:0:0:0:0:1",
      "::ffff:127.0.0.1",
      "[::ffff:7f00:1]",
    ]) {
      expect({ host, loopback: isLoopbackHost(host) }).toEqual({ host, loopback: true });
    }
    for (const host of [
      "127.0.0.01",
      "128.0.0.1",
      "::2",
      "::ffff:128.0.0.1",
      "localhost.",
      "db.example",
      "127.1",
      "",
    ]) {
      expect({ host, loopback: isLoopbackHost(host) }).toEqual({ host, loopback: false });
    }
  });
});
