/** Walks a mebibyte of each awkward text in a process of its own, and answers the ones that took over two seconds. */
import { surrealqlConfirmation } from "../../src/confirmation";
import { refusalOf } from "../../src/gate";
import { lex } from "../../src/lex";

const BYTES = 1_048_576;
const AWKWARD = [
  "'",
  "`",
  "/",
  "-",
  "(",
  "$",
  "a",
  "::",
  "/*",
  "\\",
  "|",
  "a ",
  "/'",
  "1",
  "-- \n",
  "a/",
  "/\\",
  "\\/",
  "a::",
  "::a",
  ".",
  "fn::a(",
  "\r",
  "#",
  "# \n",
  "r'",
  "$`",
  "1.",
  ";",
  "USE;",
  "OVERWRITE ",
  "FUNCTION OVERWRITE a::b(",
];

const slow: string[] = [];
for (const each of AWKWARD) {
  for (const text of [
    each.repeat(Math.floor(BYTES / each.length)),
    `${each.repeat(Math.floor(BYTES / each.length) - 1)}'`,
  ]) {
    const started = performance.now();
    refusalOf(text, lex(text));
    surrealqlConfirmation(text);
    if (performance.now() - started > 2_000) slow.push(each);
  }
}
process.stdout.write(JSON.stringify(slow));
