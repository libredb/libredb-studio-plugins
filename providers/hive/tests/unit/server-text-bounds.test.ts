/** What a long text of the server costs, measured under Node.js in a child process with 256 MiB of heap and 20 s. */
import { expect, test } from "bun:test";
import path from "node:path";
import { SERVER_TEXT_READ_CHARACTERS, serverFailure } from "../../src/server-failure";
import { secretForms } from "../../src/server-text";
import { runUnderNode } from "../helpers/node-child";

const CHILD = path.join(import.meta.dir, "..", "helpers", "server-text-child.ts");
const refused = (message: string) => ({ code: 3, sqlState: undefined, errorCode: undefined, message });
const LEFT_OUT = "(the server's text was left out because it is longer than 1 MiB)";

test("a refusal of any length is read within the memory of a small process, and line feeds at once", async () => {
  const printed = await runUnderNode(CHILD, [], { heapMiB: 256, timeoutMs: 20_000 });
  const { sentences, lineFeeds, lineFeedsMs } = printed as {
    sentences: Record<string, string[]>;
    lineFeeds: string;
    lineFeedsMs: number;
  };
  expect(Object.keys(sentences)).toHaveLength(5);
  for (const [name, [long, longest]] of Object.entries(sentences)) {
    expect([name, long, longest === LEFT_OUT]).toEqual([name, LEFT_OUT, false]);
  }
  expect(lineFeeds).toBe("The server refused the statement and gave no reason.");
  expect(lineFeedsMs).toBeLessThan(500);
}, 30_000);

test("a text that is left out keeps its kind and its code, and one that is read keeps its last cause", () => {
  const forms = secretForms(["pass-of-alice"]);
  const front = "SemanticException [Error 10001]: Table not found 'nope'\n\tat org.example.A.b(A.java:1)";
  const trace = "\n\tat org.example.A.b(A.java:1)";
  const read = `${front}${trace.repeat(1_000)}\nCaused by: org.example.E: the bottom`;
  expect(serverFailure(refused(read), forms).message).toEndWith("Caused by: the bottom");
  const long = front + trace.repeat(Math.ceil(SERVER_TEXT_READ_CHARACTERS / trace.length));
  const failure = serverFailure(refused(`${long}pass-of-alice`), forms);
  expect([failure.message, failure.kind, failure.facts.engineCode]).toEqual([LEFT_OUT, "query", "10001"]);
});
