/**
 * Reads and shows one answer of up to 990,000 parts and 31 MiB, each item of it the first argument, which a test starts
 * under Node.js with little old space. `LONG` in an item stands for five million digits, each written as an escape, and
 * `TEXT` for a text of 3,000 characters that takes two bytes for each.
 */
import { jsonSize, numbersAsTexts, parseExact } from "../../src/values/exact-json";

const item = (process.argv[2] ?? "")
  .replace("LONG", "\\u0033".repeat(5_000_000))
  .replace("TEXT", `${"x".repeat(3_000)}\u20ac`);
const each = `${item},`;
const { parts } = jsonSize(`[${each}`, { parts: 100, depth: 9 });
const count = Math.floor(Math.min(990_000 / parts, (31 * 1_048_576) / each.length));
const text = Buffer.from(`[${each.repeat(count - 1)}${item}]`).toString();
const list = parseExact(text) as unknown[];
const shown = numbersAsTexts(list) as unknown[];
console.log(shown.length === list.length ? JSON.stringify(list.at(-1)).slice(0, 100) : "lost");
