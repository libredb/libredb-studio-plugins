/**
 * Certificates made at test time with openssl in a temporary directory and never committed: a CA, a server for
 * surrealdb.test and 127.0.0.1, a server for elsewhere.test and 127.0.0.2, a client the CA signed, and a CA nobody trusts. P-256 keys, one day of validity.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TlsMaterial {
  /** Where the files are. */
  readonly directory: string;
  pem(file: string): string;
  remove(): void;
}

const CA = ["basicConstraints = critical, CA:TRUE", "keyUsage = critical, keyCertSign, cRLSign"];
const CLIENT = ["basicConstraints = CA:FALSE", "extendedKeyUsage = clientAuth"];
const SERVER = [
  "basicConstraints = CA:FALSE",
  "extendedKeyUsage = serverAuth",
  "subjectAltName = DNS:surrealdb.test, IP:127.0.0.1",
];

/** A server's certificate that is for neither the name nor the address the tests dial. */
const ELSEWHERE = [...SERVER.slice(0, 2), "subjectAltName = DNS:elsewhere.test, IP:127.0.0.2"];

export function makeTlsMaterial(): TlsMaterial {
  const dir = mkdtempSync(join(tmpdir(), "surrealdb-tls-"));
  const env = { ...process.env, OPENSSL_CONF: join(dir, "openssl.cnf") };
  writeFileSync(join(dir, "openssl.cnf"), "[req]\ndistinguished_name = dn\n[dn]\n");
  const openssl = (...args: string[]) =>
    execFileSync("openssl", args, { cwd: dir, env, stdio: ["ignore", "ignore", "pipe"] });
  let serial = 1000;
  const certificate = (name: string, subject: string, extensions: readonly string[], issuer = name) => {
    writeFileSync(join(dir, `${name}.ext`), `${extensions.join("\n")}\n`);
    openssl("genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", `${name}.key`);
    openssl("req", "-new", "-key", `${name}.key`, "-subj", `/CN=${subject}`, "-out", `${name}.csr`);
    const signer =
      issuer === name
        ? ["-key", `${name}.key`]
        : ["-CA", `${issuer}.crt`, "-CAkey", `${issuer}.key`, "-set_serial", String(serial++)];
    openssl(
      "x509",
      "-req",
      "-in",
      `${name}.csr`,
      ...signer,
      "-days",
      "1",
      "-extfile",
      `${name}.ext`,
      "-out",
      `${name}.crt`,
    );
  };
  certificate("ca", "libredb-test-ca", CA);
  certificate("other-ca", "another-test-ca", CA);
  certificate("server", "surrealdb.test", SERVER, "ca");
  certificate("elsewhere", "elsewhere.test", ELSEWHERE, "ca");
  certificate("client", "reader", CLIENT, "ca");
  return {
    directory: dir,
    pem: (file) => readFileSync(join(dir, file), "utf8"),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
