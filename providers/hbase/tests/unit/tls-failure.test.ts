/** What the code of a failed handshake says, as Node and Bun name it. */
import { expect, test } from "bun:test";
import { tlsRefusal } from "../../src/tls-failure";

test("a server that wants a client certificate says so, where none was given", () => {
  for (const code of ["ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED", "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE"]) {
    expect(tlsRefusal(code, false)).toMatchObject({ kind: "authentication", ofCertificate: true });
    expect(tlsRefusal(code, true)?.sentence).toBe(
      `The TLS handshake failed (${code}). Check the certificates under SSL / TLS.`,
    );
  }
});

test("a port without TLS, and a certificate that is not trusted or of another name", () => {
  expect(tlsRefusal("EPROTO", false)?.sentence).toContain("does not speak TLS on this port");
  expect(tlsRefusal("ERR_SSL_WRONG_VERSION_NUMBER", true)?.sentence).toContain("does not speak TLS on this port");
  for (const code of ["ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]) {
    expect(tlsRefusal(code, false)?.sentence).toStartWith(`The server's certificate could not be verified (${code}).`);
  }
  expect(tlsRefusal("ECONNRESET", false)).toBeUndefined();
});

test("a certificate that is refused is alone in saying that no request was taken", () => {
  const codes = {
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: true,
    ERR_TLS_CERT_ALTNAME_INVALID: true,
    EPROTO: false,
    ERR_SSL_WRONG_VERSION_NUMBER: false,
    ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC: false,
    ERR_SSL_PACKET_LENGTH_TOO_LONG: false,
  };
  for (const [code, settles] of Object.entries(codes)) expect(tlsRefusal(code, true)?.ofCertificate).toBe(settles);
});
