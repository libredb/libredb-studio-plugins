/**
 * Throwaway TLS material for the package's real-socket TLS tests, made with openssl when a test file loads it: an
 * authority, a server certificate it signed for `DNS:localhost, IP:127.0.0.1, IP:::1`, a client certificate, and a
 * second authority that signed nothing, so a read that trusts it is a TLS failure. Made fresh into a temporary
 * directory that is read and deleted at once, so the package commits no private key. openssl reads only this file's own
 * config, never the platform's default one, which the Windows and macOS runners cannot be assumed to have, and makes
 * RSA keys, as the libSQL and Kafka packages' TLS tests do on all three runners.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TlsMaterial {
  /** The authority that signed `server`, as PEM. */
  readonly ca: string;
  /** For localhost, 127.0.0.1 and ::1: the certificate and its private key, as PEM. */
  readonly server: { readonly cert: string; readonly key: string };
  /** The same from the same authority, out of date as soon as it was made. */
  readonly expired: { readonly cert: string; readonly key: string };
  /** What a client signs in with where the server asks for a certificate, signed by the same authority, as PEM. */
  readonly client: { readonly cert: string; readonly key: string };
  /** Another authority, which signed no certificate the server presents, as PEM. */
  readonly otherCa: string;
}

const OPENSSL_CONFIG = "openssl.cnf";
const OPENSSL_CONF = [
  "[req]",
  "distinguished_name = dn",
  "[dn]",
  "[authority]",
  "basicConstraints = critical, CA:TRUE",
  "keyUsage = critical, keyCertSign, cRLSign",
  "subjectKeyIdentifier = hash",
  "[server]",
  "basicConstraints = critical, CA:FALSE",
  "keyUsage = critical, digitalSignature",
  "extendedKeyUsage = serverAuth",
  "subjectAltName = DNS:localhost, IP:127.0.0.1, IP:::1",
  "[client]",
  "basicConstraints = critical, CA:FALSE",
  "keyUsage = critical, digitalSignature",
  "extendedKeyUsage = clientAuth",
  "",
].join("\n");

/** Makes the set and answers it as PEM text, leaving nothing on disk. */
export function makeTlsMaterial(): TlsMaterial {
  const dir = mkdtempSync(join(tmpdir(), "iceberg-tls-"));
  const at = (file: string) => join(dir, file);
  try {
    writeFileSync(at(OPENSSL_CONFIG), OPENSSL_CONF);
    const openssl = (...args: string[]): void => {
      const run = Bun.spawnSync(["openssl", ...args], {
        cwd: dir,
        env: { ...process.env, OPENSSL_CONF: at(OPENSSL_CONFIG) },
        stdout: "ignore",
        stderr: "pipe",
      });
      if (run.exitCode !== 0) {
        // A child killed by a signal reports exitCode null and its signal instead, and writes nothing to stderr.
        const how = run.signalCode ? `was killed by ${run.signalCode}` : `failed with exit ${run.exitCode}`;
        throw new Error(`openssl ${args.join(" ")} ${how}: ${run.stderr.toString()}`);
      }
    };
    const request = (name: string, subject: string): void =>
      openssl(
        "req",
        "-config",
        OPENSSL_CONFIG,
        "-new",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-subj",
        `/CN=${subject}`,
        "-keyout",
        `${name}.pem`,
        "-out",
        `${name}.csr`,
      );
    const authority = (name: string, subject: string): void => {
      request(name, subject);
      openssl(
        "x509",
        "-req",
        "-in",
        `${name}.csr`,
        "-signkey",
        `${name}.pem`,
        "-days",
        "1",
        "-sha256",
        "-extfile",
        OPENSSL_CONFIG,
        "-extensions",
        "authority",
        "-out",
        `${name}.crt`,
      );
    };
    authority("ca", "Iceberg Provider Test CA");
    authority("other", "Iceberg Provider Other CA");
    const signed = (name: string, subject: string, serial: string, extensions = name, days = "1"): void => {
      request(name, subject);
      openssl(
        "x509",
        "-req",
        "-in",
        `${name}.csr`,
        "-CA",
        "ca.crt",
        "-CAkey",
        "ca.pem",
        "-set_serial",
        serial,
        "-days",
        days,
        "-sha256",
        "-extfile",
        OPENSSL_CONFIG,
        "-extensions",
        extensions,
        "-out",
        `${name}.crt`,
      );
    };
    signed("server", "localhost", "8193");
    signed("client", "studio", "8194");
    signed("expired", "localhost", "8195", "server", "0");
    const read = (file: string) => readFileSync(at(file), "utf8");
    return {
      ca: read("ca.crt"),
      server: { cert: read("server.crt"), key: read("server.pem") },
      expired: { cert: read("expired.crt"), key: read("expired.pem") },
      client: { cert: read("client.crt"), key: read("client.pem") },
      otherCa: read("other.crt"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
