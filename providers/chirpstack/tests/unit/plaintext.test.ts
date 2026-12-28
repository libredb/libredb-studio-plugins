import { describe, expect, test } from "bun:test";
import { isLoopbackHost, plaintextKeyRefusal } from "../../src/plaintext";

describe("the API key without TLS", () => {
  const away = { host: "lns.example", tunnelled: false, tls: false, consented: false };

  test("is refused for a host that is not this machine, in a sentence that does not name it", () => {
    const refusal = plaintextKeyRefusal(away);
    expect(refusal).toStartWith("This connection would send its API key without TLS");
    expect(refusal).not.toContain("lns.example");
  });

  test("goes to this machine, through a tunnel, over TLS or by consent", () => {
    for (const open of [{ host: "127.0.0.1" }, { tunnelled: true }, { tls: true }, { consented: true }])
      expect(plaintextKeyRefusal({ ...away, ...open })).toBeUndefined();
  });

  test("this machine is a loopback address or the name localhost, and nothing that looks like one", () => {
    for (const host of ["localhost", "LOCALHOST", "127.0.0.1", "127.9.9.9", "::1", "[::1]", "::ffff:127.0.0.1"])
      expect({ host, loopback: isLoopbackHost(host) }).toEqual({ host, loopback: true });
    for (const host of ["localhost.example", "128.0.0.1", "10.0.0.1", "::2", "::ffff:10.0.0.1", "127.0.0.1.example"])
      expect({ host, loopback: isLoopbackHost(host) }).toEqual({ host, loopback: false });
  });
});
