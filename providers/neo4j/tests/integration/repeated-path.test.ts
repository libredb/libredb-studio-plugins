/**
 * A path that visits one node again and again: the record holds the node once, its JSON at every visit. The probe
 * (tests/helpers/repeated-path-probe.ts) converts such paths under Node.js in 128 MiB of old space.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MAX_ROW_BYTES } from "../../src/record-scan";

test("a value whose JSON repeats what it holds once is told its size without standing in memory", async () => {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: the probe runs under Node.js");
  const out = mkdtempSync(path.join(tmpdir(), "neo4j-path-"));
  try {
    await Bun.build({
      entrypoints: [path.join(import.meta.dir, "../helpers/repeated-path-probe.ts")],
      target: "node",
      outdir: out,
    });
    const run = Bun.spawnSync([node, "--max-old-space-size=128", path.join(out, "repeated-path-probe.js")], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    expect([run.exitCode, run.stderr.toString()]).toEqual([0, ""]);
    const value = `<value too large: more than ${MAX_ROW_BYTES} bytes>`;
    const cell = { value, bytes: value.length + 2, values: 1, replaced: "size" };
    expect(JSON.parse(run.stdout.toString())).toEqual([cell, cell, cell]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}, 90_000);
