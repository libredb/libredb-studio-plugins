/**
 * How long the gate takes over 1 MiB of each sign that could make it read a text twice, the slowest printed. It runs
 * in a process of its own, with the gate as a module on its standard input.
 */
import { readFileSync } from "node:fs";

const { readQuery } = (await import(readFileSync(0, "utf8"))) as {
  readQuery(text: string, readOnly: boolean): unknown;
};
const SIGNS = [
  ..."(<\"'#\\?a.@1",
  ...["<a", '"""', "'''", '""', "#\n", "ex:", "ex:a ", "PREFIX a: <http://example.org/> ", "<http://example.org/a> "],
  ...[
    "<<",
    "\u00e9",
    "\u{1F600}",
    "{ ",
    "1 ",
    "_:",
    "_:a.",
    "a.",
    "a-",
    "1a.",
    "\u00e9.",
    "?a.",
    "ex:a.",
    "ex:\\,",
    '"\\"',
  ],
  ...["@en-", "@en--", "%20", "a\\u00e9", "\\u", "'a' ", "a:a:", "bif:", "1e", "1."],
];
const MOST = 1_000_000;
let slowest = { slowest: 0, sign: "" };
for (const sign of SIGNS) {
  const text = `SELECT * { ${sign.repeat(Math.floor(MOST / Buffer.byteLength(sign)))}`;
  const began = performance.now();
  try {
    readQuery(text, true);
  } catch (error) {
    if ((error as Error).name !== "SparqlError") throw error;
  }
  const ms = performance.now() - began;
  if (ms > slowest.slowest) slowest = { slowest: ms, sign };
}
console.log(JSON.stringify({ ...slowest, texts: SIGNS.length }));
