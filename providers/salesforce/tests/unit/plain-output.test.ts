/** What the live script prints is given to others, so no line of it names an org, a person or a token. */
import { expect, test } from "bun:test";
import { plainLines } from "../live/plain-output";

const SECRETS = ["a-secret-of-this-test", "an.address.of.this.test"];
/** Put together here, so that no text of the repository looks like a token. */
const TOKEN = ["00D", "000000000001", "!AQ0AQ.x_y-z"].join("");

async function plain(...chunks: readonly string[]): Promise<string> {
  const lines: string[] = [];
  const stream = new Blob([...chunks]).stream();
  for await (const line of plainLines(stream, SECRETS)) lines.push(line);
  return lines.join("\n");
}

test.each([
  ["User somebody@example.com may not", "User <mail> may not"],
  [`Bearer ${TOKEN} wrong`, "Bearer <token> wrong"],
  ["https://example--dev.sandbox.my.salesforce.com/x a.lightning.force.com", "https://<host>/x <host>"],
  ["/sobjects/Account/001D000000IRFmaIAH and 001D000000IRFma.", "/sobjects/Account/<id> and <id>."],
  ["A-SECRET-of-this-test at an.address.of.this.test", "<hidden> at <hidden>"],
  [
    'ok   [9223372036854775807, "1.50", "INVALID_QUERY_LOCATOR", "nextRecordsUrl"]',
    'ok   [9223372036854775807, "1.50", "INVALID_QUERY_LOCATOR", "nextRecordsUrl"]',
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
