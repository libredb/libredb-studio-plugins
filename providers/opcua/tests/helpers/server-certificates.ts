/**
 * Server certificates made at test time with openssl, never committed: an ordinary self-signed one, a self-signed one
 * with a critical extension no OPC UA library knows, and one issued by a CA whose own certificate carries critical name
 * constraints. RSA keys, which the RSA policies need, and one-day validity.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { howItFailed } from "./spawn-outcome";

/** The PEM files of one server's identity, and of the CA that issued it where one did. */
export interface ServerCertificate {
  readonly certificateFile: string;
  readonly privateKeyFile: string;
  readonly issuerFile?: string;
}

const KEY_IDENTIFIERS = ["subjectKeyIdentifier = hash", "authorityKeyIdentifier = keyid"];
const SERVER = [
  "basicConstraints = critical, CA:FALSE",
  "keyUsage = critical, digitalSignature, nonRepudiation, keyEncipherment, dataEncipherment",
  "extendedKeyUsage = serverAuth",
  "subjectAltName = URI:urn:libredb-test-server, DNS:localhost, IP:127.0.0.1",
  ...KEY_IDENTIFIERS,
];
const CONSTRAINED_CA = [
  "basicConstraints = critical, CA:TRUE",
  "keyUsage = critical, keyCertSign, cRLSign",
  "nameConstraints = critical, permitted;DNS:localhost",
  ...KEY_IDENTIFIERS,
];

/** The three identities, their files written into `directory`, which the caller removes. */
export function serverCertificates(directory: string): {
  readonly ordinary: ServerCertificate;
  readonly criticalExtension: ServerCertificate;
  readonly constrainedCa: ServerCertificate;
} {
  if (Bun.which("openssl") === null) {
    throw new Error("No openssl on PATH: the OPC UA tests make their certificates at test time; install OpenSSL");
  }
  const config = join(directory, "openssl.cnf");
  writeFileSync(config, "[req]\ndistinguished_name = dn\n[dn]\n");
  const openssl = (...args: string[]) => {
    const run = Bun.spawnSync(["openssl", ...args], {
      cwd: directory,
      env: { ...process.env, OPENSSL_CONF: config },
      stdout: "ignore",
      stderr: "pipe",
    });
    if (run.exitCode !== 0) throw new Error(`openssl ${args.join(" ")} ${howItFailed(run)}: ${run.stderr.toString()}`);
  };
  const certificate = (name: string, extensions: readonly string[], issuer?: string): ServerCertificate => {
    writeFileSync(join(directory, `${name}.ext`), `${extensions.join("\n")}\n`);
    openssl("genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", `${name}.key`);
    openssl("req", "-new", "-key", `${name}.key`, "-subj", `/CN=libredb-test-${name}`, "-out", `${name}.csr`);
    const signer =
      issuer === undefined
        ? ["-signkey", `${name}.key`]
        : ["-CA", `${issuer}.pem`, "-CAkey", `${issuer}.key`, "-set_serial", "1000"];
    const signed = ["-days", "1", "-extfile", `${name}.ext`, "-out", `${name}.pem`];
    openssl("x509", "-req", "-in", `${name}.csr`, ...signer, ...signed);
    return {
      certificateFile: join(directory, `${name}.pem`),
      privateKeyFile: join(directory, `${name}.key`),
      ...(issuer === undefined ? {} : { issuerFile: join(directory, `${issuer}.pem`) }),
    };
  };
  certificate("ca", CONSTRAINED_CA);
  return {
    ordinary: certificate("ordinary", SERVER),
    criticalExtension: certificate("critical", [...SERVER, "1.3.6.1.4.1.99999.1 = critical, ASN1:UTF8String:x"]),
    constrainedCa: certificate("issued", SERVER, "ca"),
  };
}
