/** Which connections may go without TLS: to this machine, through a tunnel or by consent, and no other. */
import { describe, expect, test } from "bun:test";
import { isLoopbackHost, plaintextRefusal } from "../../src/plaintext";

describe("this machine", () => {
  test.each([
    "localhost",
    "LocalHost",
    "127.0.0.1",
    "127.8.9.10",
    "::1",
    "[::1]",
    "0:0:0:0:0:0:0:1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
  ])("is %s", (host) => {
    expect(isLoopbackHost(host)).toBe(true);
  });

  test.each([
    "localhost.example",
    "127.0.0.1.example",
    "128.0.0.1",
    "0.0.0.0",
    "2130706433",
    "::",
    "::2",
    "::ffff:10.0.0.1",
    "::127.0.0.1",
    "1::ffff:127.0.0.1",
    "",
  ])("is not %j", (host) => {
    expect(isLoopbackHost(host)).toBe(false);
  });
});

test("another host is refused without TLS, unless a tunnel or the consent carries it, and is not repeated", () => {
  const plain = { host: "switch1.example", tunnelled: false, tls: false, consent: false };
  expect(plaintextRefusal(plain)).toContain("no TLS");
  expect(plaintextRefusal(plain)).not.toContain("switch1");
  for (const over of [{ tls: true }, { tunnelled: true }, { consent: true }, { host: "127.0.0.1" }]) {
    expect(plaintextRefusal({ ...plain, ...over })).toBeUndefined();
  }
});
