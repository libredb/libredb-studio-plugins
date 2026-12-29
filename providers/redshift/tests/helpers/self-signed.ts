/**
 * A throwaway self-signed certificate for `localhost`, made with openssl when a test asks for it and deleted from the
 * disk at once, so the package commits no private key.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const CONFIG = "[req]\ndistinguished_name = dn\nprompt = no\n[dn]\nCN = localhost\n";

export function selfSignedPair(): { readonly cert: string; readonly key: string } {
  const directory = mkdtempSync(path.join(tmpdir(), "redshift-tls-"));
  const at = (name: string) => path.join(directory, name);
  try {
    writeFileSync(at("openssl.cnf"), CONFIG);
    const made = Bun.spawnSync(
      ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-config", at("openssl.cnf")].concat([
        "-addext",
        "subjectAltName=DNS:localhost",
        "-keyout",
        at("key.pem"),
        "-out",
        at("cert.pem"),
      ]),
      { stdout: "pipe", stderr: "pipe" },
    );
    if (made.exitCode !== 0) throw new Error(`openssl made no certificate: ${made.stderr.toString()}`);
    return { cert: readFileSync(at("cert.pem"), "utf8"), key: readFileSync(at("key.pem"), "utf8") };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
