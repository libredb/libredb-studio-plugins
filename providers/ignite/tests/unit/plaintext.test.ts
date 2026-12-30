/** Which hosts are this machine, the only ones a request reaches in the clear without a tunnel or consent. */
import { describe, expect, test } from "bun:test";
import { validateHost } from "@libredb/provider-sdk/net";
import { isLoopbackHost, plaintextRefused } from "../../src/plaintext";

const urlForm = (host: string) => validateHost(host, (message) => new Error(message));

describe("isLoopbackHost", () => {
  test.each([
    "localhost",
    "LocalHost",
    "127.0.0.1",
    "127.255.255.254",
    "::1",
    "[::1]",
    "0:0:0:0:0:0:0:1",
    "::ffff:127.0.0.1",
  ])("%s is this machine", (host) => {
    expect(isLoopbackHost(urlForm(host))).toBe(true);
  });

  test.each([
    "127.0.0.1.example.com",
    "128.0.0.1",
    "10.0.0.1",
    "::2",
    "::ffff:128.0.0.1",
    "localhost.",
    "localhost.example",
    "notlocalhost",
    "evil.localhost",
    "stack.example",
  ])("%s is not", (host) => {
    expect(isLoopbackHost(urlForm(host))).toBe(false);
  });
});

test("nothing travels in the clear unless a tunnel, consent or this machine allows it", () => {
  const facts = { host: "stack.example", tls: false, tunnelled: false, consented: false, hasPassword: true };
  expect(plaintextRefused(facts)).toBe(true);
  expect(plaintextRefused({ ...facts, hasPassword: false })).toBe(false);
  expect(plaintextRefused({ ...facts, tls: true })).toBe(false);
  expect(plaintextRefused({ ...facts, tunnelled: true })).toBe(false);
  expect(plaintextRefused({ ...facts, consented: true })).toBe(false);
  expect(plaintextRefused({ ...facts, host: "localhost" })).toBe(false);
});
