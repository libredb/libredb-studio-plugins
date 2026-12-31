/** What the code of a failed TLS connection says, as Node and Bun name it, and what it leaves open. */
import { expect, test } from "bun:test";
import { tlsRefusal } from "../../src/tls-failure";

test("a server that wants a client certificate says so, where none was given and where it takes another", () => {
  for (const code of ["ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED", "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE"]) {
    expect(tlsRefusal(code, false)).toMatchObject({ kind: "authentication", fate: "not-sent" });
    expect(tlsRefusal(code, false)?.message).toContain("asks for a client certificate");
    expect(tlsRefusal(code, true)?.message).toContain(`refused the client certificate (${code})`);
  }
  expect(tlsRefusal("ERR_SSL_TLSV1_ALERT_UNKNOWN_CA", true)).toMatchObject({ fate: "not-sent" });
});

test("a port without TLS, and a certificate that is not trusted or of another name", () => {
  for (const code of ["EPROTO", "ERR_SSL_WRONG_VERSION_NUMBER"]) {
    expect(tlsRefusal(code, true)?.message).toContain("does not speak TLS on this port");
  }
  for (const code of ["ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_HAS_EXPIRED"]) {
    expect(tlsRefusal(code, false)).toMatchObject({ kind: "connection", fate: "not-sent" });
    expect(tlsRefusal(code, false)?.message).toStartWith(`The server's certificate could not be verified (${code}).`);
  }
  expect(tlsRefusal("ECONNRESET", false)).toBeUndefined();
});

test("a record that cannot be read may stand behind the handshake, so what became of the request is open", () => {
  for (const code of ["EPROTO", "ERR_SSL_BAD_RECORD_TYPE", "ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR"]) {
    expect(tlsRefusal(code, false)?.fate).toBe("unknown");
  }
});
