/**
 * The write commands as the parser reads them: one accepted case per command and per shape of its value, what each
 * refuses before anything is sent, the writes Studio does not run and what each is told to run instead, and the tag set
 * of put-object-tagging. Whether a connection may write at all is write-policy.test.ts's.
 */
import { describe, expect, test } from "bun:test";
import { parseS3Command, type S3ConsoleCommand, type S3ParseContext } from "../../src/console/commands";

const read = (text: string, context: S3ParseContext = {}) => parseS3Command(text, context);

function command(text: string): S3ConsoleCommand {
  const result = read(text);
  if (!result.ok) throw new Error(`expected ${JSON.stringify(text)} to parse, got: ${result.refusal.message}`);
  return result.parsed.command;
}

function refused(text: string, context: S3ParseContext = {}): string {
  const result = read(text, context);
  if (result.ok) throw new Error(`expected ${JSON.stringify(text)} to be refused`);
  return result.refusal.message;
}

const tagging = (value: string): string =>
  `aws s3api put-object-tagging --bucket b --key k --tagging '${value.replaceAll("'", "'\\''")}'`;

describe("one accepted case per command and shape", () => {
  test.each<[string, S3ConsoleCommand]>([
    ["aws s3 rm s3://b/2026/a.csv", { kind: "rm", bucket: "b", key: "2026/a.csv" }],
    ["s3 rm 's3://b/a b/'", { kind: "rm", bucket: "b", key: "a b/" }],
    [
      "aws s3 cp s3://a/x/one.csv s3://b/y/two.csv",
      { kind: "cp", source: { bucket: "a", key: "x/one.csv" }, bucket: "b", key: "y/two.csv" },
    ],
    // A destination that is a bucket or a folder takes the source's own name, as the AWS CLI does.
    [
      "aws s3 cp s3://a/x/one.csv s3://b",
      { kind: "cp", source: { bucket: "a", key: "x/one.csv" }, bucket: "b", key: "one.csv" },
    ],
    [
      "aws s3 cp s3://a/x/one.csv s3://a/y/",
      { kind: "cp", source: { bucket: "a", key: "x/one.csv" }, bucket: "a", key: "y/one.csv" },
    ],
    ["aws s3 mb s3://new-bucket", { kind: "mb", bucket: "new-bucket" }],
    ["aws s3 mb s3://new-bucket/", { kind: "mb", bucket: "new-bucket" }],
    ["aws s3 rb s3://old-bucket", { kind: "rb", bucket: "old-bucket" }],
    ["aws s3api delete-object --bucket b --key k", { kind: "delete-object", bucket: "b", key: "k" }],
    [
      "aws s3api delete-object --bucket b --key k --version-id null",
      { kind: "delete-object", bucket: "b", key: "k", versionId: "null" },
    ],
    [
      "aws s3api copy-object --bucket b --key k --copy-source a/x/one.csv",
      { kind: "copy-object", source: { bucket: "a", key: "x/one.csv" }, bucket: "b", key: "k" },
    ],
    [
      "aws s3api copy-object --bucket b --key k --copy-source '/a/one two?.csv'",
      { kind: "copy-object", source: { bucket: "a", key: "one two?.csv" }, bucket: "b", key: "k" },
    ],
    // No version id holds a space, so this is a key to the end, as the AWS CLI reads it.
    [
      "aws s3api copy-object --bucket b --key k --copy-source 'b/a?versionId=x y'",
      { kind: "copy-object", source: { bucket: "b", key: "a?versionId=x y" }, bucket: "b", key: "k" },
    ],
    // The last one names the version, so a key that holds the same text can be brought back too.
    [
      "aws s3api copy-object --bucket b --key k --copy-source 'b/a?versionId=null?versionId=v1'",
      {
        kind: "copy-object",
        source: { bucket: "b", key: "a?versionId=null", versionId: "v1" },
        bucket: "b",
        key: "k",
      },
    ],
    // The same object by one of its versions: how an older version is brought back.
    [
      "aws s3api copy-object --bucket b --key k --copy-source 'b/k?versionId=v1.a'",
      { kind: "copy-object", source: { bucket: "b", key: "k", versionId: "v1.a" }, bucket: "b", key: "k" },
    ],
    [
      "aws s3api abort-multipart-upload --bucket b --key k --upload-id u1",
      { kind: "abort-multipart-upload", bucket: "b", key: "k", uploadId: "u1" },
    ],
    [
      tagging('{"TagSet":[{"Key":"env","Value":"it\'s <dev>"},{"Value":"","Key":"é"}]}'),
      {
        kind: "put-object-tagging",
        bucket: "b",
        key: "k",
        tags: [
          { key: "env", value: "it's <dev>" },
          { key: "é", value: "" },
        ],
      },
    ],
    [
      `${tagging('{ "TagSet": [] }')} --version-id v1`,
      { kind: "put-object-tagging", bucket: "b", key: "k", versionId: "v1", tags: [] },
    ],
  ])("%s", (text, expected) => {
    expect(command(text)).toEqual(expected);
  });
});

const SCHEME = (verb: string) =>
  `${verb} takes a path that begins with s3://: Studio copies and deletes on the server alone, and never touches a local file.`;
const DOWNLOAD = " To save an object as a file, use the object's Download in Studio.";
const DOTS = (subject: string) =>
  `${subject} holds a . or .. segment, which a proxy may resolve to another object before the server reads it, so Studio writes to no such key.`;
const CP_PATHS =
  "cp takes two paths, the source and then the destination: write aws s3 cp s3://bucket/key s3://bucket/key, in single quotes where one holds a space.";
const COPY_SOURCE =
  "--copy-source takes BUCKET/KEY, or BUCKET/KEY?versionId=ID for one version of it, with the key as it is, not percent-encoded.";
const TAGGING = `--tagging takes the whole tag set as JSON, such as '{"TagSet":[{"Key":"env","Value":"dev"}]}'; an empty TagSet removes every tag.`;

describe("what a write command refuses before anything is sent", () => {
  test.each([
    [
      "aws s3 rm",
      "rm needs an object: write aws s3 rm s3://bucket/key. To delete an empty bucket, run aws s3 rb s3://bucket.",
    ],
    [
      "aws s3 rm s3://b/",
      "rm needs an object: write aws s3 rm s3://bucket/key. To delete an empty bucket, run aws s3 rb s3://bucket.",
    ],
    [
      "aws s3 rm s3://b/a s3://b/c",
      "rm takes one path: write aws s3 rm s3://bucket/key, in single quotes if it holds a space.",
    ],
    ["aws s3 rm b/a", SCHEME("rm")],
    ["aws s3 rm s3://b/a/../c", DOTS("The path's key")],
    ["aws s3 cp", CP_PATHS],
    ["aws s3 cp s3://b/a", CP_PATHS],
    ["aws s3 cp s3://b/a s3://b/c s3://b/d", CP_PATHS],
    ["aws s3 cp s3://b/a .", `${SCHEME("cp")}${DOWNLOAD}`],
    ["aws s3 cp s3://b/a s3:/b/c", `${SCHEME("cp")}${DOWNLOAD}`],
    ["aws s3 cp ./a.csv s3://b/a", SCHEME("cp")],
    ["aws s3 cp s3://b s3://b/a", "cp needs a source object: write aws s3 cp s3://bucket/key s3://bucket/key."],
    ["aws s3 cp s3://b/a s3://", "cp needs a destination: write aws s3 cp s3://bucket/key s3://bucket/key."],
    [
      "aws s3 cp s3://b/dir/ s3://c/",
      "cp takes the copy's name from the source, and a source that ends with / gives none: write the destination's whole key with aws s3api copy-object.",
    ],
    [
      "aws s3 cp s3://b/dir/a s3://b/dir/",
      "The source and the destination are the same object, so there is nothing to copy. To bring an older version back, name it: aws s3api copy-object with --copy-source 'BUCKET/KEY?versionId=ID'.",
    ],
    [
      "aws s3api copy-object --bucket b --key k --copy-source b/k",
      "The source and the destination are the same object, so there is nothing to copy. To bring an older version back, name it: aws s3api copy-object with --copy-source 'BUCKET/KEY?versionId=ID'.",
    ],
    ["aws s3 cp s3://b/a/./c s3://b/d", DOTS("The path's key")],
    [
      "aws s3 cp s3://b/a s3://b/../../d",
      "The path's key names no object inside its bucket once its . and .. segments are resolved, and a server or proxy that resolves them would read something else, so Studio does not open it.",
    ],
    [
      `aws s3 cp s3://b/${"a".repeat(600)} s3://b/${"d".repeat(600)}/`,
      "The path is longer than 1,024 bytes, the longest key S3 allows: shorten it.",
    ],
    ["aws s3 mb", "mb takes one bucket: write aws s3 mb s3://bucket."],
    ["aws s3 mb s3://", "mb takes one bucket: write aws s3 mb s3://bucket."],
    ["aws s3 mb s3://a s3://b", "mb takes one bucket: write aws s3 mb s3://bucket."],
    ["aws s3 mb s3://a/b", "mb takes one bucket: write aws s3 mb s3://bucket."],
    ["aws s3 mb a", SCHEME("mb")],
    [
      "aws s3 mb s3://-a",
      "The path's bucket is not a bucket name Studio addresses: a bucket name is 1 to 255 letters, digits, dots, hyphens or underscores, starting and ending with a letter or digit.",
    ],
    ["aws s3 rb s3://a/b", "rb takes one bucket: write aws s3 rb s3://bucket."],
    ["aws s3api delete-object --bucket b", "delete-object needs --key: write --key followed by the object's key."],
    [
      "aws s3api delete-object --bucket b --key k --version-id=",
      "--version-id takes the id list-object-versions shows under VersionId, or null for the version written before versioning.",
    ],
    ["aws s3api delete-object --bucket b --key ./k", DOTS("--key")],
    ["aws s3api copy-object --bucket b --key k", `copy-object needs --copy-source: ${COPY_SOURCE}`],
    ["aws s3api copy-object --bucket b --key k --copy-source a", COPY_SOURCE],
    ["aws s3api copy-object --bucket b --key k --copy-source a/", COPY_SOURCE],
    ["aws s3api copy-object --bucket b --key k --copy-source s3://a/k", COPY_SOURCE],
    [
      "aws s3api copy-object --bucket b --key k --copy-source arn:aws:s3:us-east-1:1:accesspoint/ap/object/k",
      "--copy-source's bucket is not a bucket name Studio addresses: a bucket name is 1 to 255 letters, digits, dots, hyphens or underscores, starting and ending with a letter or digit.",
    ],
    ["aws s3api copy-object --bucket b --key k --copy-source a/x/../y", DOTS("--copy-source's key")],
    [
      `aws s3api copy-object --bucket b --key k --copy-source a/${"k".repeat(1_025)}`,
      "--copy-source's key is longer than 1,024 bytes, the longest key S3 allows: shorten it.",
    ],
    [
      `aws s3api copy-object --bucket b --key k --copy-source 'a/k?versionId=${"v".repeat(1_025)}'`,
      "--copy-source's version id is longer than 1,024 bytes, the longest version id S3 gives.",
    ],
    [
      "aws s3api abort-multipart-upload --bucket b --key k",
      "abort-multipart-upload needs --upload-id: write --upload-id followed by the id list-multipart-uploads shows under UploadId.",
    ],
    ["aws s3api put-object-tagging --bucket b --key k", `put-object-tagging needs --tagging: ${TAGGING}`],
    // The AWS CLI's shorthand, and every JSON that is not the one shape.
    ...[
      "TagSet=[{Key=env,Value=dev}]",
      "",
      "[]",
      "null",
      '{"TagSet":{}}',
      '{"TagSet":[],"More":1}',
      '{"TagSet":["env"]}',
      '{"TagSet":[{"Key":"env"}]}',
      '{"TagSet":[{"Key":"env","Value":1}]}',
      '{"TagSet":[{"Key":"env","Value":"a","More":""}]}',
      '{"TagSet":[{"Key":"","Value":"a"}]}',
    ].map((value): [string, string] => [tagging(value), TAGGING]),
    [
      tagging('{"TagSet":[{"Key":"a","Value":"1"},{"Key":"a","Value":"2"}]}'),
      "--tagging names a tag key more than once: give each key one value.",
    ],
    ...["\\u0001", "\\ud800", "\\uffff"].map((text): [string, string] => [
      tagging(`{"TagSet":[{"Key":"a","Value":"${text}"}]}`),
      "--tagging holds a character XML cannot carry, and S3 takes a tag set as XML: write the tag without it.",
    ]),
  ])("%s", (text, sentence) => {
    expect(refused(text)).toBe(sentence);
  });

  test("a copy is held to the pinned bucket at both of its ends", () => {
    const pinned = { pinnedBucket: "sales", writes: true };
    for (const text of [
      "aws s3 cp s3://other/a s3://sales/a",
      "aws s3 cp s3://sales/a s3://other/a",
      "aws s3api copy-object --bucket sales --key a --copy-source other/a",
      "aws s3api copy-object --bucket other --key a --copy-source sales/a",
    ])
      expect(refused(text, pinned)).toBe(
        "The command names a bucket other than this connection's sales: the Bucket field on the connection decides which bucket Studio reads.",
      );
    expect(read("aws s3 cp s3://sales/a s3://sales/b", pinned).ok).toBe(true);
  });

  test.each([
    [
      "aws s3 rm s3://b/dir/ --recursive",
      "--recursive is refused: a write here names one object, so nothing changes that the command does not name. aws s3 ls s3://bucket/prefix --recursive lists the keys.",
    ],
    [
      "aws s3 cp s3://b/dir/ s3://c/ --recursive",
      "--recursive is refused: a write here names one object, so nothing changes that the command does not name. aws s3 ls s3://bucket/prefix --recursive lists the keys.",
    ],
    [
      "aws s3 rb s3://b --force",
      "--force is refused: it deletes every object in the bucket first, and Studio deletes one object per command.",
    ],
    ["aws s3 rm s3://b/k --dryrun", "--dryrun is refused: Studio asks before it writes and names what would change."],
    [
      "aws s3api delete-object --bucket b --key k --bypass-governance-retention",
      "--bypass-governance-retention is refused: Studio deletes nothing a retention rule protects.",
    ],
    [
      "aws s3api delete-object --bucket b --key k --mfa 'serial 123456'",
      "--mfa is refused: a code typed here would be kept in the query history.",
    ],
    ["aws s3 rm s3://b/k --quiet", "rm takes no option --quiet: it takes its path alone."],
    ["aws s3 cp s3://b/k s3://b/j --acl private", "cp takes no option --acl: it takes its two paths alone."],
    ["aws s3 mb s3://b --tags a b", "mb takes no option --tags: it takes its path alone."],
    [
      "aws s3api copy-object --bucket b --key k --copy-source a/k --metadata-directive REPLACE",
      "copy-object takes no option --metadata-directive: it takes --bucket, --key and --copy-source.",
    ],
  ])("%s", (text, sentence) => {
    expect(refused(text)).toBe(sentence);
  });
});

const NOT_RUN = (verb: string) =>
  `${verb} writes, and is not one of the writes Studio runs, which are aws s3 rm, cp, mb and rb and aws s3api delete-object, copy-object, put-object-tagging and abort-multipart-upload: run it with the AWS CLI or your server's own tools.`;

describe("the writes Studio does not run", () => {
  test.each([
    ["aws s3 website s3://b", NOT_RUN("website")],
    ["aws s3 sync . s3://b", NOT_RUN("sync")],
    [
      "aws s3 mv s3://b/k s3://b/j",
      "mv copies an object and then deletes it, and a run that stops between the two leaves both, so Studio does not run it: run aws s3 cp, look at the copy, and then run aws s3 rm.",
    ],
    ["aws s3api put-object --bucket b --key k", NOT_RUN("put-object")],
    ["aws s3api delete-objects --bucket b", NOT_RUN("delete-objects")],
    ["aws s3api put-bucket-policy --bucket b", NOT_RUN("put-bucket-policy")],
    ["aws s3api create-bucket --bucket b", "create-bucket is written aws s3 mb s3://bucket in Studio."],
    ["aws s3api delete-bucket --bucket b", "delete-bucket is written aws s3 rb s3://bucket in Studio."],
    [
      "aws s3api delete-object-tagging --bucket b --key k",
      `delete-object-tagging is written aws s3api put-object-tagging in Studio, with --tagging '{"TagSet":[]}'.`,
    ],
  ])("%s, the same on every connection", (text, sentence) => {
    expect(refused(text)).toBe(sentence);
    expect(refused(text, { writes: false, readOnly: "connection" })).toBe(sentence);
    expect(refused(text, { writes: true })).toBe(sentence);
  });
});

test("the reads offered to an agent hold no write: each is refused as one outside them", () => {
  for (const text of [
    "aws s3 rm s3://b/k",
    "aws s3 mb s3://b",
    "aws s3api delete-object --bucket b --key k",
    "aws s3api copy-object --bucket b --key k --copy-source a/k",
    "aws s3 mv s3://b/k s3://b/j",
  ]) {
    const result = read(text, { draftedOnly: true });
    expect([text, result.ok ? "parsed" : result.refusal.code]).toEqual([text, "write-command"]);
  }
});
