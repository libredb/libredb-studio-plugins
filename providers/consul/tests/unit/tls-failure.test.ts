/** What the code of a failed handshake says, as Node and Bun name it. */
import { expect, test } from "bun:test";
import { tlsRefusal } from "../../src/tls-failure";

test("an agent that wants a client certificate says so, where none was given", () => {
  for (const code of ["ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED", "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE"]) {
    expect(tlsRefusal(code, false)).toMatchObject({ kind: "authentication" });
    expect(tlsRefusal(code, true)?.sentence).toBe(
      `The TLS handshake failed (${code}). Check the certificates under SSL / TLS.`,
    );
  }
});

test("a port without TLS, and a certificate that is not trusted or of another name", () => {
  expect(tlsRefusal("EPROTO", false)?.sentence).toContain("does not speak TLS on this port");
  expect(tlsRefusal("ERR_SSL_WRONG_VERSION_NUMBER", true)?.sentence).toContain("does not speak TLS on this port");
  for (const code of ["ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]) {
    expect(tlsRefusal(code, false)?.sentence).toStartWith(`The agent's certificate could not be verified (${code}).`);
  }
  expect(tlsRefusal("ECONNRESET", false)).toBeUndefined();
});

test("only a certificate, asked for or not trusted, says that no request was sent", () => {
  const before = (code: string) => tlsRefusal(code, false)?.beforeSend;
  expect(
    ["ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED"].map(before),
  ).toEqual([true, true, true]);
  expect(
    ["EPROTO", "ERR_SSL_WRONG_VERSION_NUMBER", "ERR_SSL_BAD_RECORD_TYPE", "ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR"].map(
      before,
    ),
  ).toEqual([false, false, false, false]);
});
