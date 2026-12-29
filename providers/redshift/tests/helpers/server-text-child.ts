/**
 * What tests/unit/server-text-bounds.test.ts runs in a process of its own, under a memory limit: refusals as long as
 * the server writes them and at the longest length that is read, made of the characters that cost the most. It prints
 * the sentence of each and how long the slowest took.
 */
import { readReport, SERVER_TEXT_READ_BYTES, serverFailure } from "../../src/server-failure";
import { secretForms } from "../../src/server-text";
import { failure } from "./messages";

const forms = secretForms(["pass-of-alice"]);

let slowest = 0;
function sentence(part: string, bytes: number): string {
  const message = part.repeat(Math.floor(bytes / Buffer.byteLength(part)));
  const started = performance.now();
  const report = readReport(failure("42601", message).subarray(5));
  const { message: shown } = serverFailure(report, { forms, statement: "x", asked: false });
  slowest = Math.max(slowest, performance.now() - started);
  return shown.slice(0, 40);
}

const PARTS = {
  backslashes: "\\",
  escapes: "\\u005c",
  mixed: "\\\\u005c\\n",
  "wide characters": "\\\\\u0131",
  controls: "\\\u0001",
  "line feeds": "\n",
  blanks: " ",
  quotes: "'",
  percents: "%25",
};
const sentences = Object.fromEntries(
  Object.entries(PARTS).map(([name, part]) => [
    name,
    [sentence(part, 1024 * 1024), sentence(part, SERVER_TEXT_READ_BYTES)],
  ]),
);
console.log(JSON.stringify({ sentences, slowest }));
