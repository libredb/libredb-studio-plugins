/**
 * A TLS stream that breaks after the server read a write: D1 may have run it, so the refusal says so. The session has
 * to trust the stand-in's certificate first, so it runs in a child started with it (tests/helpers/tls-child.ts).
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MAY_HAVE_RUN } from "../../src/transport";
import { selfSignedPair } from "../helpers/self-signed";

let scratch = "";

beforeAll(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "d1-tls-broken-"));
  const { cert, key } = selfSignedPair();
  writeFileSync(path.join(scratch, "cert.pem"), cert);
  writeFileSync(path.join(scratch, "key.pem"), key, { mode: 0o600 });
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

test("a TLS stream that breaks after the server read a write says that D1 may have run it", () => {
  const [cert, key] = [path.join(scratch, "cert.pem"), path.join(scratch, "key.pem")];
  const child = Bun.spawnSync(
    [process.execPath, path.join(import.meta.dir, "..", "helpers", "tls-child.ts"), cert, key],
    { stdout: "pipe", stderr: "pipe", timeout: 30_000, env: { ...process.env, NODE_EXTRA_CA_CERTS: cert } },
  );
  expect(child.stderr.toString()).toBe("");
  const { received, refusal } = JSON.parse(child.stdout.toString()) as {
    received: unknown[];
    refusal: { kind: string; message: string };
  };
  expect(received).toEqual([{ sql: "SELECT 1" }, { sql: "INSERT INTO t VALUES (1)" }]);
  expect(refusal.kind).toBe("connection");
  expect(refusal.message).toContain("TLS");
  expect(refusal.message).toEndWith(`. ${MAY_HAVE_RUN}`);
}, 40_000);
