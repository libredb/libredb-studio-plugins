/**
 * A bucket's settings: each read's "not configured" by its error code whatever the status, a policy kept as the text
 * the server sent, and every setting's XML under the AWS CLI's names with nothing dropped. The answers are the ones
 * RustFS 1.0.1 and 1.0.7, Silo, Garage v2.4.1 and Ceph Squid gave, measured on 2026-12-22.
 */
import { describe, expect, test } from "bun:test";
import { readBucketSetting, type S3SettingOperation } from "../../src/bucket-settings";
import { createS3Client, type S3Client, type S3Operation } from "../../src/client";
import { S3ServerError, toProviderError } from "../../src/errors";
import { readXml } from "../../src/xml";
import {
  errorXml,
  type FakeS3Answer,
  fakeS3Transport,
  TEST_TRANSPORT_OPTIONS,
  xmlAnswer,
} from "../helpers/fake-transport";

const CALL = { signal: new AbortController().signal, deadline: Date.now() + 60_000 };
const CONTEXT = {
  region: "us-east-1",
  signs: true,
  clock: () => new Date(),
  secretForms: [],
  endpointText: "http://localhost:9000",
};

const clientOf = (answer: FakeS3Answer): S3Client =>
  createS3Client(fakeS3Transport(() => answer).createTransport(TEST_TRANSPORT_OPTIONS));

type Read = (client: S3Client) => Promise<unknown>;
const setting =
  (operation: S3SettingOperation): Read =>
  (client) =>
    client.getBucketSetting(operation, "sales", CALL);
const policy: Read = (client) => client.getBucketPolicy("sales", CALL);
const tagging: Read = (client) => client.getBucketTagging("sales", CALL);

async function sentence(read: Promise<unknown>, operation: S3Operation): Promise<string> {
  const error = await read.then(
    () => {
      throw new Error("expected a failure");
    },
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(S3ServerError);
  return (toProviderError(error, operation, CONTEXT) as Error).message;
}

/** Each read, its "not configured" code, and the statuses the measured servers answer the code with. */
const NOT_CONFIGURED: readonly (readonly [S3Operation, Read, string, readonly number[], unknown])[] = [
  ["GetBucketPolicy", policy, "NoSuchBucketPolicy", [404], null],
  [
    "GetBucketLifecycleConfiguration",
    setting("GetBucketLifecycleConfiguration"),
    "NoSuchLifecycleConfiguration",
    [404],
    null,
  ],
  ["GetBucketCors", setting("GetBucketCors"), "NoSuchCORSConfiguration", [404], null],
  ["GetBucketTagging", tagging, "NoSuchTagSet", [404], []],
  [
    "GetBucketEncryption",
    setting("GetBucketEncryption"),
    "ServerSideEncryptionConfigurationNotFoundError",
    [400, 404],
    null,
  ],
  [
    "GetObjectLockConfiguration",
    setting("GetObjectLockConfiguration"),
    "ObjectLockConfigurationNotFoundError",
    [404],
    null,
  ],
  ["GetPublicAccessBlock", setting("GetPublicAccessBlock"), "NoSuchPublicAccessBlockConfiguration", [500, 404], null],
];

describe("not configured is an answer, read from the code", () => {
  test.each(NOT_CONFIGURED)("%s", async (_operation, read, code, statuses, none) => {
    for (const status of statuses) {
      expect(await read(clientOf(xmlAnswer(errorXml(code, "nothing here"), status)))).toEqual(none);
      // Ceph sends these codes with an empty Message.
      expect(await read(clientOf(xmlAnswer(errorXml(code, ""), status)))).toEqual(none);
    }
  });

  test("another read's code, or the status alone, is a failure and not an answer", async () => {
    for (const [operation, read, , statuses] of NOT_CONFIGURED) {
      const other = operation === "GetBucketCors" ? "NoSuchTagSet" : "NoSuchCORSConfiguration";
      for (const code of [other, "NoSuchBucket", "InternalError"]) {
        // oxlint-disable-next-line no-await-in-loop -- one read after another keeps a failing case's name plain.
        await sentence(read(clientOf(xmlAnswer(errorXml(code, "no"), statuses[0]))), operation);
      }
    }
  });

  test("a bucket with no notifications answers an empty document, and so may any setting", async () => {
    const operations = {
      GetBucketNotificationConfiguration: "NotificationConfiguration",
      GetBucketLifecycleConfiguration: "LifecycleConfiguration",
      GetObjectLockConfiguration: "ObjectLockConfiguration",
    } as const;
    for (const [operation, root] of Object.entries(operations)) {
      const answer = xmlAnswer(`<${root} xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></${root}>`);
      // oxlint-disable-next-line no-await-in-loop -- one read after another keeps a failing case's name plain.
      expect(await setting(operation as S3SettingOperation)(clientOf(answer))).toBeNull();
    }
  });

  test("a refusal and a 501 are failures in the read's own words", async () => {
    expect(await sentence(policy(clientOf(xmlAnswer(errorXml("AccessDenied", "no"), 403))), "GetBucketPolicy")).toBe(
      'This access key may not read the policy of bucket "sales" (s3:GetBucketPolicy). The server answers the same way for a bucket that does not exist, so this does not say that bucket "sales" exists.',
    );
    const read = setting("GetPublicAccessBlock");
    expect(
      await sentence(read(clientOf(xmlAnswer(errorXml("NotImplemented", "no"), 501))), "GetPublicAccessBlock"),
    ).toBe(
      'This server does not implement GetPublicAccessBlock, so it cannot read the public access block of bucket "sales": it answered 501 Not Implemented.',
    );
  });

  test("an answer over its cap is worded without a prefix to narrow, which the read does not have", async () => {
    const read = policy(clientOf({ status: 200, body: "x".repeat(1_048_577) }));
    const error = await read.catch((caught: unknown) => caught);
    expect((toProviderError(error, "GetBucketPolicy", CONTEXT) as Error).message).toBe(
      'The server\'s answer to read the policy of bucket "sales" passed 1 MiB, the most Studio reads for it, so it was dropped.',
    );
  });
});

describe("the policy's text", () => {
  test("is the server's own, valid JSON or not", async () => {
    for (const text of ['{"Version":"2012-10-17","Statement":[]}', '{"Version": oops', "allow all"]) {
      // oxlint-disable-next-line no-await-in-loop -- one read after another keeps a failing case's name plain.
      expect(await policy(clientOf({ status: 200, body: text }))).toBe(text);
    }
  });

  test("an empty body, bytes that are no text and a compressed body are refused", async () => {
    const notS3 =
      'The endpoint answered read the policy of bucket "sales" with something that is not an S3 answer: check that Port is the S3 API port (MinIO and RustFS serve their consoles on another port).';
    for (const body of ["", " \n", new Uint8Array([0xff, 0xfe, 0x00])]) {
      // oxlint-disable-next-line no-await-in-loop -- one read after another keeps a failing case's name plain.
      expect(await sentence(policy(clientOf({ status: 200, body })), "GetBucketPolicy")).toBe(notS3);
    }
    expect(
      await sentence(policy(clientOf({ status: 200, body: "{}", contentEncoding: "gzip" })), "GetBucketPolicy"),
    ).toContain("with a compressed body (gzip)");
  });
});

function read(operation: S3SettingOperation, xml: string): unknown {
  const parsed = readXml(new TextEncoder().encode(xml));
  if (!parsed.ok) throw new Error(parsed.reason);
  return readBucketSetting(operation, parsed.root);
}

describe("a setting's document, under the AWS CLI's names", () => {
  test("lifecycle rules: Ceph's Prefix beside a Filter, counts as numbers, an empty Filter kept", () => {
    expect(
      read(
        "GetBucketLifecycleConfiguration",
        "<LifecycleConfiguration><Rule><ID>clean</ID><Prefix></Prefix><Status>Enabled</Status><AbortIncompleteMultipartUpload><DaysAfterInitiation>7</DaysAfterInitiation></AbortIncompleteMultipartUpload></Rule><Rule><ID>logs</ID><Filter><Prefix>logs/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>30</Days></Expiration></Rule><Rule><ID>30</ID><Filter></Filter><Status>Disabled</Status><Expiration><ExpiredObjectDeleteMarker>true</ExpiredObjectDeleteMarker></Expiration></Rule></LifecycleConfiguration>",
      ),
    ).toEqual({
      Rules: [
        { ID: "clean", Prefix: "", Status: "Enabled", AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 } },
        { ID: "logs", Filter: { Prefix: "logs/" }, Status: "Enabled", Expiration: { Days: 30 } },
        { ID: "30", Filter: {}, Status: "Disabled", Expiration: { ExpiredObjectDeleteMarker: true } },
      ],
    });
  });

  test("a filter's one tag stays one, and an And's tags are a list; transitions are lists of one too", () => {
    expect(
      read(
        "GetBucketLifecycleConfiguration",
        "<LifecycleConfiguration><Rule><Filter><Tag><Key>a</Key><Value>1</Value></Tag></Filter><Transition><Days>5</Days><StorageClass>COLD</StorageClass></Transition></Rule><Rule><Filter><And><Prefix>p/</Prefix><Tag><Key>a</Key><Value>1</Value></Tag><ObjectSizeGreaterThan>10</ObjectSizeGreaterThan></And></Filter><NoncurrentVersionTransition><NoncurrentDays>3</NoncurrentDays></NoncurrentVersionTransition></Rule></LifecycleConfiguration>",
      ),
    ).toEqual({
      Rules: [
        { Filter: { Tag: { Key: "a", Value: "1" } }, Transitions: [{ Days: 5, StorageClass: "COLD" }] },
        {
          Filter: { And: { Prefix: "p/", Tags: [{ Key: "a", Value: "1" }], ObjectSizeGreaterThan: 10 } },
          NoncurrentVersionTransitions: [{ NoncurrentDays: 3 }],
        },
      ],
    });
  });

  test("CORS rules, encryption, object lock and the public access block", () => {
    expect(
      read(
        "GetBucketCors",
        "<CORSConfiguration><CORSRule><ID>web</ID><AllowedOrigin>https://a.example.com</AllowedOrigin><AllowedMethod>GET</AllowedMethod><AllowedMethod>HEAD</AllowedMethod><AllowedHeader>*</AllowedHeader><ExposeHeader>ETag</ExposeHeader><MaxAgeSeconds>3000</MaxAgeSeconds></CORSRule></CORSConfiguration>",
      ),
    ).toEqual({
      CORSRules: [
        {
          ID: "web",
          AllowedOrigins: ["https://a.example.com"],
          AllowedMethods: ["GET", "HEAD"],
          AllowedHeaders: ["*"],
          ExposeHeaders: ["ETag"],
          MaxAgeSeconds: 3000,
        },
      ],
    });
    expect(
      read(
        "GetBucketEncryption",
        "<ServerSideEncryptionConfiguration><Rule><ApplyServerSideEncryptionByDefault><SSEAlgorithm>AES256</SSEAlgorithm></ApplyServerSideEncryptionByDefault><BucketKeyEnabled>false</BucketKeyEnabled></Rule></ServerSideEncryptionConfiguration>",
      ),
    ).toEqual({
      Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" }, BucketKeyEnabled: false }],
    });
    expect(
      read(
        "GetObjectLockConfiguration",
        "<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>GOVERNANCE</Mode><Days>1</Days></DefaultRetention></Rule></ObjectLockConfiguration>",
      ),
    ).toEqual({ ObjectLockEnabled: "Enabled", Rule: { DefaultRetention: { Mode: "GOVERNANCE", Days: 1 } } });
    expect(
      read(
        "GetPublicAccessBlock",
        "<PublicAccessBlockConfiguration><BlockPublicAcls>true</BlockPublicAcls><IgnorePublicAcls>true</IgnorePublicAcls><BlockPublicPolicy>false</BlockPublicPolicy><RestrictPublicBuckets>maybe</RestrictPublicBuckets></PublicAccessBlockConfiguration>",
      ),
    ).toEqual({
      BlockPublicAcls: true,
      IgnorePublicAcls: true,
      BlockPublicPolicy: false,
      RestrictPublicBuckets: "maybe",
    });
  });

  test("numbers past 2^53, years and counts; blocked encryption types as a list; an empty expiration as none", () => {
    expect(
      read(
        "GetBucketLifecycleConfiguration",
        "<LifecycleConfiguration><Rule><Expiration>\n  </Expiration><Filter>\n</Filter><NoncurrentVersionExpiration><NewerNoncurrentVersions>3</NewerNoncurrentVersions></NoncurrentVersionExpiration></Rule><Rule><Filter><ObjectSizeLessThan>9007199254740993</ObjectSizeLessThan></Filter></Rule></LifecycleConfiguration>",
      ),
    ).toEqual({
      Rules: [
        { Expiration: {}, Filter: {}, NoncurrentVersionExpiration: { NewerNoncurrentVersions: 3 } },
        { Filter: { ObjectSizeLessThan: "9007199254740993" } },
      ],
    });
    expect(
      read(
        "GetObjectLockConfiguration",
        "<ObjectLockConfiguration><Rule><DefaultRetention><Years>2</Years></DefaultRetention></Rule></ObjectLockConfiguration>",
      ),
    ).toEqual({ Rule: { DefaultRetention: { Years: 2 } } });
    expect(
      read(
        "GetBucketEncryption",
        "<ServerSideEncryptionConfiguration><Rule><BlockedEncryptionTypes><EncryptionType>SSE-C</EncryptionType></BlockedEncryptionTypes></Rule></ServerSideEncryptionConfiguration>",
      ),
    ).toEqual({ Rules: [{ BlockedEncryptionTypes: { EncryptionType: ["SSE-C"] } }] });
  });

  test("notifications: Silo's queue, Ceph's topic, a function and the event bridge", () => {
    const filter = "<Filter><S3Key><FilterRule><Name>prefix</Name><Value>in/</Value></FilterRule></S3Key></Filter>";
    const Filter = { Key: { FilterRules: [{ Name: "prefix", Value: "in/" }] } };
    expect(
      read(
        "GetBucketNotificationConfiguration",
        `<NotificationConfiguration><QueueConfiguration><Id>q</Id>${filter}<Event>s3:ObjectCreated:*</Event><Queue>arn:minio:sqs::PRIMARY:webhook</Queue></QueueConfiguration><TopicConfiguration><Id>t</Id><Topic>arn:aws:sns:default::events</Topic>${filter}<Event>s3:ObjectCreated:*</Event><Event>s3:ObjectRemoved:*</Event></TopicConfiguration><CloudFunctionConfiguration><CloudFunction>arn:f</CloudFunction><Event>s3:ObjectCreated:*</Event></CloudFunctionConfiguration><EventBridgeConfiguration/></NotificationConfiguration>`,
      ),
    ).toEqual({
      QueueConfigurations: [
        { Id: "q", Filter, Events: ["s3:ObjectCreated:*"], QueueArn: "arn:minio:sqs::PRIMARY:webhook" },
      ],
      TopicConfigurations: [
        {
          Id: "t",
          TopicArn: "arn:aws:sns:default::events",
          Filter,
          Events: ["s3:ObjectCreated:*", "s3:ObjectRemoved:*"],
        },
      ],
      LambdaFunctionConfigurations: [{ LambdaFunctionArn: "arn:f", Events: ["s3:ObjectCreated:*"] }],
      EventBridgeConfiguration: {},
    });
  });

  test("an element the reader does not know is kept, repeated ones as a list", () => {
    expect(
      read(
        "GetBucketLifecycleConfiguration",
        "<LifecycleConfiguration><ExpiryUpdatedAt>2026-12-22T00:00:00Z</ExpiryUpdatedAt><Rule><Zone>a</Zone><Zone>b</Zone><__proto__><Deep>x</Deep></__proto__></Rule></LifecycleConfiguration>",
      ),
    ).toEqual({
      ExpiryUpdatedAt: "2026-12-22T00:00:00Z",
      Rules: [
        Object.fromEntries<unknown>([
          ["Zone", ["a", "b"]],
          ["__proto__", { Deep: "x" }],
        ]),
      ],
    });
  });

  test("another document, and text beside elements, is no setting", () => {
    expect(read("GetBucketCors", "<LifecycleConfiguration/>")).toBeUndefined();
    expect(read("GetBucketCors", "<CORSConfiguration>words</CORSConfiguration>")).toBeUndefined();
    expect(
      read("GetBucketCors", "<CORSConfiguration><CORSRule>words<ID>a</ID></CORSRule></CORSConfiguration>"),
    ).toBeUndefined();
  });
});
