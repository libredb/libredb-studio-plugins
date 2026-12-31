/**
 * What tests/unit/decode-bounds.test.ts runs in a process of its own, under a memory limit: the largest values and the
 * largest plan an answer can hold, each read once. It prints how long each text came to be.
 */
import { charsetOf, TEXT_ENCODINGS } from "../../src/charset";
import { shownPlan } from "../../src/plan";
import { secretForms } from "../../src/server-text";
import { ANSWER_MAX_BYTES } from "../../src/transport";

const lengths: Record<string, number> = {};
for (const name of TEXT_ENCODINGS) {
  // ASCII but for one character: a text of one byte a character is the longest there is.
  const bytes = Buffer.alloc(ANSWER_MAX_BYTES, "a");
  bytes.writeUInt16BE(0xb0a1, 0);
  lengths[name] = charsetOf(name).decode(bytes).length;
}
const forms = secretForms(["pass-of-alice"]);
for (const part of ["\\", "\\u005c", "x"]) {
  // A line that nearly fills what is read, so that nearly all of it is looked through.
  const line = `${part.repeat(Math.floor(1_000_000 / part.length))}\n`;
  const plan = Buffer.from(line.repeat(Math.floor(ANSWER_MAX_BYTES / line.length)));
  lengths[`plan of ${part}`] = shownPlan(plan, { forms, charset: charsetOf("utf-8") }).join("").length;
}
console.log(JSON.stringify(lengths));
