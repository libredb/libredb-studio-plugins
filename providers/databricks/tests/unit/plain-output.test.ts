/** What the live script prints is given to others, so no line of it names a workspace, a person or a token. */
import { expect, test } from "bun:test";
import { plainLines } from "../live/plain-output";

const SECRETS = ["a-secret-of-this-test", "an.address.of.this.test"];
/** Put together here, so that no text of the repository looks like a token. */
const TOKEN = `dapi${"0".repeat(16)}`;
const SIGNED = ["eyJ", "abc.eyJdef.sig-na_ture"].join("");

async function plain(...chunks: readonly string[]): Promise<string> {
  const lines: string[] = [];
  const stream = new Blob([...chunks]).stream();
  for await (const line of plainLines(stream, SECRETS)) lines.push(line);
  return lines.join("\n");
}

test.each([
  ["User somebody@example.com does not have SELECT", "User <mail> does not have SELECT"],
  [`the token ${TOKEN} and ${TOKEN}-2`, "the token <token> and <token>"],
  [`Bearer ${SIGNED}, wrong`, "Bearer <token>, wrong"],
  ["https://adb-1.2.azuredatabricks.net/x example.cloud.databricks.com", "https://<host>/x <host>"],
  ["Its id is 01f0abcd-0123-4567-89ab-0123456789ab.", "Its id is <id>."],
  ["/sql/1.0/warehouses/0123456789abcdef", "/sql/1.0/warehouses/<id>"],
  ["A-SECRET-of-this-test at an.address.of.this.test", "<hidden> at <hidden>"],
  [
    'ok   [9223372036854775807, "1.50", "[PARSE_SYNTAX_ERROR]"]',
    'ok   [9223372036854775807, "1.50", "[PARSE_SYNTAX_ERROR]"]',
  ],
])("%j", async (said, shown) => {
  expect(await plain(said)).toBe(shown);
});

test("a line is read whole, however it arrives, and the last one without its end", async () => {
  const encoder = new TextEncoder();
  const [secret] = SECRETS as [string];
  const pieces = ["one ", secret.slice(0, 9), `${secret.slice(9)}\ntwo a@exam`, "ple.com\nend"];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece));
      controller.close();
    },
  });
  const lines: string[] = [];
  for await (const line of plainLines(stream, SECRETS)) lines.push(line);
  expect(lines).toEqual(["one <hidden>", "two <mail>", "end"]);
});
