/** What a code of the runtime says of a TLS connection that did not come up. */
import { expect, test } from "bun:test";
import { tlsFailure } from "../../src/tls-failure";
import { optionsOf } from "../helpers/line";

const plain = optionsOf(636, { tls: { mode: "verify-full" } });
const withCertificate = { ...plain, tls: { ...plain.tls, cert: Buffer.from("x") } as never };
const REFUSED = "The TLS handshake with 127.0.0.1:636 failed: the server refused it.";

test.each([
  ["ERR_SSL_TLSV1_ALERT_UNKNOWN_CA", plain, `${REFUSED} It may ask for a client certificate.`],
  ["ERR_SSL_TLSV1_ALERT_UNKNOWN_CA", withCertificate, `${REFUSED} Check the client certificate and its key.`],
  [
    "ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED",
    withCertificate,
    `${REFUSED} Check the client certificate and its key.`,
  ],
  ["CERT_NOT_YET_VALID", plain, "The certificate of 127.0.0.1:636 is out of date, or not valid yet."],
  ["ECONNRESET", plain, undefined],
])("%s", (code, options, message) => {
  expect(tlsFailure(options, code)?.message).toBe(message as string);
});
