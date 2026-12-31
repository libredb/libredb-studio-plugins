/** What the live script prints is given to others, so no line of it names an account, a key or a database. */
import { expect, test } from "bun:test";
import { plainLines } from "../live/plain-output";

const SECRETS = ["trial-project", "trial-project-key-id-0123", "", "libredb-trial"];
/** The line a key begins or ends with, made here so that no file holds one. */
const mark = (word: string): string => `-----${word} PRIVATE KEY-----`;

async function plain(...chunks: readonly string[]): Promise<string> {
  const lines: string[] = [];
  for await (const line of plainLines(new Blob([...chunks]).stream(), SECRETS)) lines.push(line);
  return lines.join("\n");
}

test.each([
  ["Session not found: projects/x/instances/y/databases/z/sessions/s (now)", "Session not found: <name> (now)"],
  ["reader@x.iam.gserviceaccount.com may not read", "<account> may not read"],
  ["Bearer ya29.a0Af_b-c.d", "Bearer <token>"],
  ["assertion eyJhbGciOi.eyJpc3Mi.c2ln", "assertion <token>"],
  [`key ${mark("BEGIN")}\\nMIIE\\n${mark("END")}!`, "key <key>!"],
  [`key ${mark("BEGIN")}\\nMIIE`, "key <key>"],
  ["TRIAL-PROJECT and trial-project-key-id-0123 on libredb-trial", "<hidden> and <hidden> on <hidden>"],
  ["ok   120 ms, 20 of 20", "ok   120 ms, 20 of 20"],
])("%j", async (said, shown) => {
  expect(await plain(said)).toBe(shown);
});

test("a line is read whole, however it arrives, and the last one without its end", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of ["one trial-", "project\ntwo projects/a", "/b\nend"])
        controller.enqueue(encoder.encode(piece));
      controller.close();
    },
  });
  const lines: string[] = [];
  for await (const line of plainLines(stream, SECRETS)) lines.push(line);
  expect(lines).toEqual(["one <hidden>", "two <name>", "end"]);
});
