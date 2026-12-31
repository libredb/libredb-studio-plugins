/**
 * What an assistant's reads hold while their statements wait, read over the real driver by a child under Node.js
 * (tests/helpers/waiting-reads.ts). Node keeps what the variables of a waiting function held last, and Bun does not, so
 * only Node shows it.
 */
import { expect, test } from "bun:test";
import path from "node:path";

test("a read that waits for its statement's end keeps no value of the row it measured last", async () => {
  const { outputs } = await Bun.build({
    entrypoints: [path.join(import.meta.dir, "../helpers/waiting-reads.ts")],
    target: "node",
    external: ["pg-native"],
  });
  const child = Bun.spawn(["node", "--expose-gc", "--max-old-space-size=200", "--input-type=module", "-"], {
    stdin: outputs[0]!,
    stdout: "pipe",
    stderr: "ignore",
    timeout: 20_000,
  });
  const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);

  expect(code).toBe(0);
  expect(JSON.parse(text)).toEqual({
    made: 3,
    standing: 0,
    answered: [100_000, 100_000, 100_000],
  });
}, 30_000);
