import { describe, expect, test } from "bun:test";
import { isLoopbackHost, plaintextRefused } from "../../src/plaintext";

const LOCAL = ["localhost", "127.0.0.1", "127.255.255.255", "[::1]", "[0:0:0:0:0:0:0:1]", "[::ffff:127.0.0.1]"];
const FAR = [
  "localhost.",
  "localhost.example.com",
  "127.0.0.256",
  "127.0.0.01",
  "127.1",
  "0.0.0.0",
  "[::]",
  "[::ffff:128.0.0.1]",
  "ldap.example.test",
];

describe("a sign-in in the clear", () => {
  test("goes to this machine alone", () => {
    for (const host of LOCAL) expect(isLoopbackHost(host)).toBe(true);
    for (const host of FAR) expect(isLoopbackHost(host)).toBe(false);
  });

  test("is refused unless one thing allows it", () => {
    const far = { host: "ldap.example.test", tls: false, tunnelled: false, consented: false };
    expect(plaintextRefused(far)).toBe(true);
    expect(plaintextRefused({ ...far, tls: true })).toBe(false);
    expect(plaintextRefused({ ...far, tunnelled: true })).toBe(false);
    expect(plaintextRefused({ ...far, consented: true })).toBe(false);
    expect(plaintextRefused({ ...far, host: "[::1]" })).toBe(false);
  });
});
