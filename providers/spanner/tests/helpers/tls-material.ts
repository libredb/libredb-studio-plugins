/**
 * Certificates made at test time with openssl in a temporary directory and never committed: a CA, a server for Google's
 * name, and a server for another name and this machine's address. P-256 keys, one day of validity.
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
const SERVER = [
  "basicConstraints = CA:FALSE",
  "extendedKeyUsage = serverAuth",
  "subjectAltName = DNS:spanner.googleapis.com",
];

/** For the address the tests dial, and not for Google's name. */
const ELSEWHERE = [...SERVER.slice(0, 2), "subjectAltName = DNS:elsewhere.test, IP:127.0.0.1"];

export function makeTlsMaterial(): TlsMaterial {
  const dir = mkdtempSync(join(tmpdir(), "spanner-tls-"));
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
  certificate("server", "spanner.googleapis.com", SERVER, "ca");
  certificate("elsewhere", "elsewhere.test", ELSEWHERE, "ca");
  return {
    directory: dir,
    pem: (file) => readFileSync(join(dir, file), "utf8"),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
