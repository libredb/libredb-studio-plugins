/**
 * Throwaway TLS material for the package's real-socket TLS tests, made with openssl when a test file loads it: an
 * authority, a server certificate for `localhost` alone and a client certificate, both signed by it, and an authority
 * that signed nothing here. Made fresh into a temporary directory that is read and deleted at once, so the package
 * commits no private key. openssl reads only this file's own config, never the platform's default one, which the Windows
 * and macOS runners cannot be assumed to have.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A certificate and its private key, as PEM. */
export interface TlsPair {
  readonly cert: string;
  readonly key: string;
}

export interface TlsMaterial {
  /** The authority that signed `server` and `client`. */
  readonly ca: TlsPair;
  readonly otherCa: TlsPair;
  readonly server: TlsPair;
  readonly client: TlsPair;
}

/** The common name of the client certificate. */
export const CLIENT_NAME = "oracle-provider-test-client";

const OPENSSL_CONFIG = "openssl.cnf";
const OPENSSL_CONF = [
  "[req]",
  "distinguished_name = dn",
  "[dn]",
  "[authority]",
  "basicConstraints = critical, CA:TRUE",
  "keyUsage = critical, keyCertSign, cRLSign",
  "[server]",
  "basicConstraints = critical, CA:FALSE",
  "extendedKeyUsage = serverAuth",
  "subjectAltName = DNS:localhost",
  "[client]",
  "basicConstraints = critical, CA:FALSE",
  "extendedKeyUsage = clientAuth",
  "",
].join("\n");

/** Makes the set and answers it as PEM text, leaving nothing on disk. */
export function makeTlsMaterial(): TlsMaterial {
  const dir = mkdtempSync(join(tmpdir(), "oracle-tls-"));
  const at = (file: string) => join(dir, file);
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
  /** The text openssl wrote, with the line ends of every platform: on Windows it writes two signs for each. */
  const pem = (file: string): string => readFileSync(at(file), "utf8").replaceAll("\r\n", "\n");
  /** A certificate for `subject`, signed by `issuer`, or by its own key where it is `name` itself. */
  const make = (name: string, subject: string, extensions: string, issuer: string, serial: number): TlsPair => {
    const [key, csr, crt] = [`${name}.key`, `${name}.csr`, `${name}.crt`];
    openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${subject}`, "-keyout", key, "-out", csr);
    const signer = issuer === name ? ["-signkey", key] : ["-CA", `${issuer}.crt`, "-CAkey", `${issuer}.key`];
    const what = ["-days", "1", "-set_serial", String(serial), "-extfile", OPENSSL_CONFIG, "-extensions", extensions];
    openssl("x509", "-req", "-sha256", "-in", csr, ...signer, ...what, "-out", crt);
    return { cert: pem(crt), key: pem(key) };
  };
  try {
    writeFileSync(at(OPENSSL_CONFIG), OPENSSL_CONF);
    return {
      ca: make("ca", "Oracle Provider Test CA", "authority", "ca", 1),
      otherCa: make("other", "Oracle Provider Other CA", "authority", "other", 2),
      server: make("server", "localhost", "server", "ca", 3),
      client: make("client", CLIENT_NAME, "client", "ca", 4),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
