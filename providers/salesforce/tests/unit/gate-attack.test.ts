/** 100,000 texts nobody thought of, put to the gate and to a second reader (tests/helpers/gate-attack.ts). */
import { expect, test } from "bun:test";
import { type AttackResult, clauseIn } from "../helpers/gate-attack";
import { READS, REFUSED } from "../helpers/statements";

test("the second reader tells the clauses from the names", () => {
  for (const text of READS) expect({ text, found: clauseIn(text) }).toEqual({ text, found: null });
  const clauses = REFUSED.filter(([, sentence]) => /^(?:FOR|UPDATE|ALL ROWS)/.test(sentence)).map(([text]) => text);
  expect(clauses.length).toBeGreaterThan(15);
  for (const text of clauses) expect({ text, found: clauseIn(text) !== null }).toEqual({ text, found: true });
  for (const text of ["SELECT Id FROM A LIMIT 1FOR VIEW", "SELECT Id FROM A WHERE D = 2026-01-01FOR VIEW"]) {
    expect(clauseIn(text)).not.toBeNull();
  }
});

test("no text that passes holds a clause that changes something", async () => {
  const script = Bun.fileURLToPath(new URL("../helpers/gate-attack.ts", import.meta.url));
  const child = Bun.spawn([process.execPath, script, "100000"], { stdout: "pipe", stderr: "inherit", timeout: 60_000 });
  const [printed, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  expect(exitCode).toBe(0);
  const { passed, refused, missed } = JSON.parse(printed) as AttackResult;
  expect(missed).toEqual([]);
  expect(passed + refused).toBe(100_000);
  // Enough of them pass for the search to mean something.
  expect(passed).toBeGreaterThan(5_000);
}, 70_000);
