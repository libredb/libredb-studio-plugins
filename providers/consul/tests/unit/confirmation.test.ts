/** What asks before it runs, and what a reader is told of a delete under a prefix. */
import { expect, test } from "bun:test";
import { consulConfirmation } from "../../src/confirmation";

const asks = (...operations: string[]) => ({ kind: "operations", operations }) as never;
const READ_ONLY = { readOnly: true, fields: {}, withheld: [] };

test("a put and a delete ask, and a put that only creates does not", () => {
  expect(consulConfirmation("kv put a x")).toEqual(asks("kv put"));
  expect(consulConfirmation("kv put -cas -modify-index=7 a x")).toEqual(asks("kv put"));
  expect(consulConfirmation("kv put -cas -modify-index=0 a x")).toEqual(asks());
  expect(consulConfirmation("kv delete a")).toEqual(asks("kv delete"));
  expect(consulConfirmation("kv delete -cas -modify-index=0 a")).toEqual(asks("kv delete"));
});

test("a read asks nothing", () => {
  for (const text of ["kv get a", "kv get -recurse", "kv get -keys a", "catalog nodes", "health state critical"]) {
    expect(consulConfirmation(text)).toEqual(asks());
  }
});

test("a delete under a prefix asks for the prefix, and names it where it cannot be typed as it is shown", () => {
  expect(consulConfirmation("kv delete -recurse app")).toEqual({
    kind: "operations",
    operations: ["kv delete"],
    typed: { type: "text", text: "app" },
  });
  expect(consulConfirmation("kv delete -recurse 'app\u202e/'")).toEqual({
    kind: "operations",
    operations: ["kv delete"],
    typed: { type: "connection-name", targets: ["every key that begins with app\\u202e/"] },
  });
});

test("what cannot be read is refused in the reader's words, on one line", () => {
  expect(consulConfirmation("kv get a b")).toEqual({
    kind: "refusal",
    sentence: "kv get takes one key. Flags stand before it. Nothing was sent.",
  });
  const { sentence } = consulConfirmation("kv get a; 'b\u202e'") as { sentence: string };
  expect(sentence).not.toMatch(/[\p{Cc}\p{Cf}]/u);
});

test("a read-only connection refuses each write here as its run does", () => {
  for (const [text, name] of [
    ["kv put a x", "kv put"],
    ["kv put -cas -modify-index=0 a x", "kv put"],
    ["kv delete a", "kv delete"],
    ["kv delete -recurse a", "kv delete"],
  ] as const) {
    expect(consulConfirmation(text, READ_ONLY)).toEqual({
      kind: "refusal",
      sentence: `This connection is read-only, and ${name} writes. Nothing was sent.`,
    });
  }
  expect(consulConfirmation("kv get a", READ_ONLY)).toEqual(asks());
});
