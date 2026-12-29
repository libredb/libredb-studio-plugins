/**
 * What tests/unit/server-text-bounds.test.ts runs in a process of its own, under a memory limit: refusals as long as
 * the server writes them and at the longest length that is read, made of the characters that cost the most. It prints
 * the sentence of each and how long the slowest took.
 */
import { readServerError, SERVER_TEXT_READ_BYTES, serverFailure } from "../../src/server-failure";
import { secretForms } from "../../src/server-text";
import { errorPart } from "./wire";

const forms = secretForms(["pass-of-alice"]);

let slowest = 0;
function sentence(part: string, bytes: number): string {
  const message = part.repeat(Math.floor(bytes / Buffer.byteLength(part)));
  const started = performance.now();
  const error = readServerError({ attributes: 0, ...errorPart({ code: 257, message }) });
  const { message: shown } = serverFailure(error, { forms, statement: "x", readOnly: true });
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
  places: ": line 1 col 1 (at pos 1",
  percents: "%25",
};
const sentences = Object.fromEntries(
  Object.entries(PARTS).map(([name, part]) => [
    name,
    [sentence(part, 24 * 1024 * 1024), sentence(part, SERVER_TEXT_READ_BYTES)],
  ]),
);
console.log(JSON.stringify({ sentences, slowest }));
