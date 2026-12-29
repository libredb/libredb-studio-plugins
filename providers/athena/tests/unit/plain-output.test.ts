/** What the live script prints is given to others, so no line of it names an account, a key or an address. */
import { expect, test } from "bun:test";
import { plainLines } from "../live/plain-output";

const SECRETS = [
  "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
  "IQoJb3JpZ2luX2VjEXAMPLE==",
  "vpce-1.athena.eu-west-1.vpce.amazonaws.com",
];

async function plain(...chunks: readonly string[]): Promise<string> {
  const lines: string[] = [];
  const stream = new Blob([...chunks]).stream();
  for await (const line of plainLines(stream, SECRETS)) lines.push(line);
  return lines.join("\n");
}

test.each([
  [
    "FAIL a page: threw User: arn:aws:iam::123456789012:user/me is not authorized to perform: athena:GetWorkGroup",
    "FAIL a page: threw User: <arn> is not authorized to perform: athena:GetWorkGroup",
  ],
  ['{"refused":"arn:aws-cn:s3:::my-results"}', '{"refused":"<arn>"}'],
  ["the bucket aws-athena-results-123456789012-eu-west-1", "the bucket aws-athena-results-<account>-eu-west-1"],
  ["Unable to write to s3://my-results/a b", "Unable to write to <s3> b"],
  ["No access for account 123456789012. ARN:AWS:IAM::123456789012:root", "No access for account <account>. <arn>"],
  ["S3://my-results/a, s3a://my-results/b", "<s3> <s3>"],
  ["the key AKIAIOSFODNN7EXAMPLE and ASIAIOSFODNN7EXAMPLE", "the key <key> and <key>"],
  [`x-amz-security-token:${SECRETS[1]}\\nhost:${SECRETS[2]}`, "x-amz-security-token:<hidden>\\nhost:<hidden>"],
  [`getaddrinfo ENOTFOUND ${SECRETS[2]!.toUpperCase()} (${SECRETS[0]})`, "getaddrinfo ENOTFOUND <hidden> (<hidden>)"],
  [
    'ok   [9007199254740993, "12345678901234567890.123456789012345678"]',
    'ok   [9007199254740993, "12345678901234567890.123456789012345678"]',
  ],
])("%j", async (said, shown) => {
  expect(await plain(said)).toBe(shown);
});

test("a line is read whole, however it arrives, and the last one without its end", async () => {
  const encoder = new TextEncoder();
  const [secret] = SECRETS as [string];
  const pieces = ["one ", secret.slice(0, 9), `${secret.slice(9)}\ntwo 1234567`, "89012\nend"];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece));
      controller.close();
    },
  });
  const lines: string[] = [];
  for await (const line of plainLines(stream, SECRETS)) lines.push(line);
  expect(lines).toEqual(["one <hidden>", "two <account>", "end"]);
});
