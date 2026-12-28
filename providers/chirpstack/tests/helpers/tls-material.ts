/** A CA and a server certificate for localhost, made with openssl into a temporary directory and never committed. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface TlsMaterial {
  readonly ca: string;
  /** A CA that signed nothing here. */
  readonly otherCa: string;
  readonly cert: string;
  readonly key: string;
}

export function makeTlsMaterial(): TlsMaterial {
  if (Bun.which("openssl") === null)
    throw new Error("No openssl on PATH: the TLS tests make their certificates with it");
  const dir = mkdtempSync(path.join(tmpdir(), "chirpstack-tls-"));
  writeFileSync(path.join(dir, "openssl.cnf"), "[req]\ndistinguished_name = dn\n[dn]\n");
  const openssl = (...args: string[]) => {
    const env = { ...process.env, OPENSSL_CONF: path.join(dir, "openssl.cnf") };
    const run = Bun.spawnSync(["openssl", ...args], { cwd: dir, env, stdout: "ignore", stderr: "pipe" });
    if (run.exitCode !== 0)
      throw new Error(`openssl ${args[0]} ended with ${run.signalCode ?? run.exitCode}: ${run.stderr.toString()}`);
  };
  const certificate = (name: string, extensions: readonly string[], issuer?: string) => {
    writeFileSync(path.join(dir, `${name}.ext`), `${extensions.join("\n")}\n`);
    openssl("genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", `${name}.key`);
    openssl("req", "-new", "-key", `${name}.key`, "-subj", `/CN=${name}`, "-out", `${name}.csr`);
    const signer = issuer
      ? ["-CA", `${issuer}.crt`, "-CAkey", `${issuer}.key`, "-set_serial", "7"]
      : ["-key", `${name}.key`];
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
  const authority = ["basicConstraints = critical, CA:TRUE", "keyUsage = critical, keyCertSign, cRLSign"];
  try {
    certificate("ca", authority);
    certificate("other-ca", authority);
    certificate("server", ["subjectAltName = DNS:localhost", "extendedKeyUsage = serverAuth"], "ca");
    const pem = (file: string) => readFileSync(path.join(dir, file), "utf8");
    return { ca: pem("ca.crt"), otherCa: pem("other-ca.crt"), cert: pem("server.crt"), key: pem("server.key") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
