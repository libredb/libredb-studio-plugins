/** The lists of names: one name stands in one of them, written as the gate looks it up. */
import { expect, test } from "bun:test";
import { EFFECTS, GRAMMAR_WORDS, READS } from "../../src/functions";

test("no name is in two lists, and each is in small letters", () => {
  const all = [...EFFECTS, ...READS, ...GRAMMAR_WORDS];
  expect(new Set(all).size).toBe(all.length);
  expect(all.filter((name) => !/^[a-z]\w*$/.test(name) || name !== name.toLowerCase())).toEqual([]);
  expect(READS.size).toBeGreaterThan(400);
});

test("nothing that acts on the server or reaches out of it by its name is held for a read", () => {
  const acts =
    /flush|compact_|migrate|reconcile|purge|kill|gc_|discard|drop|delete|truncate|sleep|setval|nextval|set_config|load|file|http|url|exec|^ai_|copy|write/;
  expect([...READS, ...GRAMMAR_WORDS].filter((name) => acts.test(name))).toEqual([]);
});
