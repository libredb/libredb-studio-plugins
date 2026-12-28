/**
 * The package's SigV4 held to the AWS Signature Version 4 test suite, all 24 vectors, the one with a session token
 * among them, and the signer of a DynamoDB request held to the headers it signs and to the clock at send time. The
 * suite's own key pair and token are AWS's published documentation examples, not credentials.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { SigningInput } from "@libredb/provider-sdk/net";
import { amzDateOf, dynamoSigner, signatureV4 } from "../../src/sigv4";
import suite from "../fixtures/aws-sigv4/sigv4-suite.json" with { type: "json" };
import { ACCESS_KEY_ID, KEY_FIELDS, SECRET_ACCESS_KEY, SESSION_TOKEN } from "../helpers/credentials";

interface SuiteVector {
  readonly name: string;
  readonly request: {
    readonly method: string;
    readonly path: string;
    readonly query: Readonly<Record<string, string | null | readonly (string | null)[]>>;
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
  };
  readonly authorization: string;
}

/** The fixture holds one vector's authorization in parts, and its header says why. */
type HeldVector = Omit<SuiteVector, "authorization"> &
  (Pick<SuiteVector, "authorization"> | { readonly authorizationParts: readonly string[] });

const vectors = (suite.vectors as unknown as readonly HeldVector[]).map((vector): SuiteVector =>
  "authorization" in vector ? vector : { ...vector, authorization: vector.authorizationParts.join(", ") },
);
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const encoded = (text: string): string =>
  encodeURIComponent(text).replace(/[!'()*]/g, (each) => `%${each.charCodeAt(0).toString(16).toUpperCase()}`);

test.each(vectors.map((vector) => [vector.name, vector] as const))(
  "signs the AWS suite's vector to its published Authorization: %s",
  (_name, { request, authorization }) => {
    const query = Object.entries(request.query)
      .flatMap(([name, value]) =>
        (Array.isArray(value) ? value : [value]).map((one) => `${encoded(name)}=${encoded(one ?? "")}`),
      )
      .sort()
      .join("&");
    const canonical = {
      method: request.method,
      canonicalUri: request.path.split("/").map(encoded).join("/"),
      canonicalQuery: query,
      headers: Object.fromEntries(
        Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), String(value)]),
      ),
      payloadHash: sha256(request.body ?? ""),
    };
    const { region, service, amzDate } = suite.header;
    expect(signatureV4(canonical, suite.header, { region, service, amzDate })).toBe(authorization);
  },
);

test("the suite is whole, its vector with a session token included", () => {
  expect(vectors).toHaveLength(24);
  expect(vectors.find(({ name }) => name === "post-sts-header-before")?.authorization).toContain(
    "SignedHeaders=host;x-amz-date;x-amz-security-token,",
  );
});

test("a date is YYYYMMDDTHHMMSSZ in UTC", () => {
  expect(amzDateOf(new Date("2015-08-30T12:36:00.123Z"))).toBe("20150830T123600Z");
});

describe("a DynamoDB request's signer", () => {
  const keys = { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY };
  const input: SigningInput = {
    method: "POST",
    host: "127.0.0.1:8000",
    path: "/",
    query: "",
    headers: Object.freeze({
      host: "127.0.0.1:8000",
      "accept-encoding": "identity",
      "content-length": "2",
      "content-type": "application/x-amz-json-1.0",
      "user-agent": "LibreDB-Studio",
      "x-amz-target": "DynamoDB_20120810.ListTables",
    }),
    body: "{}",
  };
  const at = (seconds: number) => new Date(Date.UTC(2026, 11, 28, 13, 14, seconds));

  test("signs the content type, the host, the date and the target, over the body's hash", () => {
    const sent = dynamoSigner(keys, "eu-west-1", () => at(5)).sign(input);
    expect(Object.keys(sent).sort()).toEqual(["authorization", "x-amz-date"]);
    expect(sent.authorization).toBe(
      signatureV4(
        {
          method: "POST",
          canonicalUri: "/",
          canonicalQuery: "",
          headers: {
            "content-type": "application/x-amz-json-1.0",
            host: "127.0.0.1:8000",
            "x-amz-date": "20261228T131405Z",
            "x-amz-target": "DynamoDB_20120810.ListTables",
          },
          payloadHash: sha256("{}"),
        },
        keys,
        { region: "eu-west-1", service: "dynamodb", amzDate: "20261228T131405Z" },
      ),
    );
    expect(sent.authorization).toContain("SignedHeaders=content-type;host;x-amz-date;x-amz-target, Signature=");
  });

  test("a session token is sent and signed", () => {
    const signer = dynamoSigner({ ...keys, sessionToken: SESSION_TOKEN }, "eu-west-1", () => at(5));
    const sent = signer.sign(input);
    expect(sent["x-amz-security-token"]).toBe(SESSION_TOKEN);
    expect(sent.authorization).toContain(
      "SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target,",
    );
    expect([...signer.headerNames].sort()).toEqual(["authorization", "x-amz-date", "x-amz-security-token"]);
    expect(sent.authorization).not.toContain(KEY_FIELDS.password);
  });

  test("the clock is read when a request is sent, not when the signer is made", () => {
    let reads = 0;
    const signer = dynamoSigner(keys, "us-east-1", () => at((reads += 1)));
    expect(reads).toBe(0);
    expect(signer.sign(input)["x-amz-date"]).toBe("20261228T131401Z");
    expect(signer.sign(input)["x-amz-date"]).toBe("20261228T131402Z");
  });
});
