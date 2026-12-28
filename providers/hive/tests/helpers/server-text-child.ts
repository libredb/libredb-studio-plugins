/**
 * What tests/unit/server-text-bounds.test.ts runs in a process of its own, under a memory limit: refusals whose words
 * are as long as a message may be, and refusals at the longest length that is read, made of escapes or line feeds. It
 * prints the sentence of each and how long the line feeds took.
 */
import { SERVER_TEXT_READ_CHARACTERS, serverFailure } from "../../src/server-failure";
import { secretForms } from "../../src/server-text";

const refused = (message: string) => ({ code: 3, sqlState: undefined, errorCode: undefined, message });
const forms = secretForms(["pass-of-alice"]);

function sentence(part: string, length: number): string {
  const message = part.repeat(Math.floor(length / part.length));
  return serverFailure(refused(message), forms).message.slice(0, 80);
}

const PARTS = {
  backslashes: "\\",
  escapes: "\\u005c",
  mixed: "\\\\u005c\\n",
  "wide characters": "\\\\\u0131",
  controls: "\\\u0001",
};
const results = Object.entries(PARTS).map(([name, part]) => [
  name,
  [sentence(part, 24 * 1024 * 1024), sentence(part, SERVER_TEXT_READ_CHARACTERS)],
]);
const started = performance.now();
const lineFeeds = sentence("\n", SERVER_TEXT_READ_CHARACTERS);
const lineFeedsMs = performance.now() - started;
console.log(JSON.stringify({ sentences: Object.fromEntries(results), lineFeeds, lineFeedsMs }));
