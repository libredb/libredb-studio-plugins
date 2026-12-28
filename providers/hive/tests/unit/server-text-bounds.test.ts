/** What a long text of the server costs, measured under Node.js in a child process with 256 MiB of heap and 20 s. */
import { expect, test } from "bun:test";
import path from "node:path";
import { SERVER_TEXT_READ_CHARACTERS, serverFailure } from "../../src/server-failure";
import { secretForms } from "../../src/server-text";
import { runUnderNode } from "../helpers/node-child";

const CHILD = path.join(import.meta.dir, "..", "helpers", "server-text-child.ts");
const refused = (message: string) => ({ code: 3, sqlState: undefined, errorCode: undefined, message });
const LEFT_OUT = "(the server's text was left out because it is longer than 1 MiB)";

test("a refusal of any length is read within the memory of a small process", async () => {
  const results = (await runUnderNode(CHILD, [], { heapMiB: 256, timeoutMs: 20_000 })) as Record<string, string[]>;
  expect(Object.keys(results)).toHaveLength(5);
  for (const [name, [long, longest]] of Object.entries(results)) {
    expect([name, long, longest === LEFT_OUT]).toEqual([name, LEFT_OUT, false]);
  }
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
