/** What the code of a failed handshake says, as Node and Bun name it. */
import { expect, test } from "bun:test";
import { tlsRefusal } from "../../src/tls-failure";

test("a server that wants a client certificate says so, where none was given", () => {
  for (const code of ["ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED", "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE"]) {
    expect(tlsRefusal(code, false)).toMatchObject({ kind: "authentication" });
    expect(tlsRefusal(code, true)?.sentence).toBe(`The TLS handshake failed (${code}).`);
  }
});

test("a port without TLS, and a certificate that is not trusted or of another name", () => {
  expect(tlsRefusal("EPROTO", false)?.sentence).toBe("The server does not speak TLS on this port.");
  expect(tlsRefusal("ERR_SSL_WRONG_VERSION_NUMBER", true)?.sentence).toContain("does not speak TLS on this port");
  for (const code of ["ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]) {
    expect(tlsRefusal(code, false)?.sentence).toBe(`The server's certificate could not be verified (${code}).`);
  }
  expect(tlsRefusal("ECONNRESET", false)).toBeUndefined();
});
