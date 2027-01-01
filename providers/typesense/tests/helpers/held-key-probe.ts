/** Searches a text of 32 MiB that is nothing but escapes for a key, in a process of its own. */
import { searchFor } from "../../src/held-key";

const [kind = ""] = process.argv.slice(2);
const TEXTS: Readonly<Record<string, string>> = {
  backslashes: "\\",
  numbers: "\\u005c",
  pairs: "\\\\u005c",
};
const unit = TEXTS[kind];
if (unit === undefined) throw new Error(`no text ${kind}`);
const text = unit.repeat(Math.floor((32 * 1_048_576) / unit.length));
const started = performance.now();
const found = searchFor("admin-key-of-nobody-0001")(text);
console.log(JSON.stringify({ found, ms: Math.round(performance.now() - started) }));
