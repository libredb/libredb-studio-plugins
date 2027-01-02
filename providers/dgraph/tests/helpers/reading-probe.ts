/** Reads texts of 256 KiB, each of a few signs repeated, in a process of its own that its test bounds in time. */
import { readText } from "../../src/reading";

const SIGNS = ["(", ")", "{", "}", "a ", '"', '\\"', '"\\', "<", "<a", "/", "@", "@a", "$", ".", "é", "a:", "#", ",/"];
const REPEATED = [
  ...SIGNS,
  "(/",
  "(/\\",
  "{a(",
  "{a{",
  "(a(",
  "schema{",
  "x as ",
  "a,",
  "(a:",
  "-",
  "{a(first:",
  "1",
  "a@b:",
];

const times = REPEATED.map((signs) => {
  const text = signs.repeat(Math.floor(262_144 / signs.length));
  const started = performance.now();
  readText(text);
  return [signs, Math.round(performance.now() - started)] as const;
});
console.log(JSON.stringify(times));
