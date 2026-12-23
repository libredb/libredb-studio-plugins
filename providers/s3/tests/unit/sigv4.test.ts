/**
 * The S3 signer's contract with the byte transport's hook: three returned names, the signed headers, the date read at
 * send time, the empty-payload hash, and the canonical query sorted by the signer itself. The SigV4 functions it signs
 * with are held to the AWS suite's vectors in sigv4-vectors.test.ts. The key pair is generated for each run.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { SigningInput } from "@libredb/provider-sdk/net";
import { EMPTY_PAYLOAD_SHA256, s3Signer, sha256Checksum, signatureV4 } from "../../src/sigv4";

describe("s3Signer", () => {
  const credentials = {
    accessKeyId: `AKID${randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase()}`,
    secretAccessKey: randomUUID(),
  };
  const input: SigningInput = {
    method: "GET",
    host: "127.0.0.1:9000",
    path: "/sales",
    query: "prefix=a&list-type=2",
    headers: Object.freeze({
      host: "127.0.0.1:9000",
      "accept-encoding": "identity",
      range: "bytes=0-9",
      "x-amz-checksum-mode": "ENABLED",
    }),
    body: "",
  };

  test("lists exactly the three names it returns", () => {
    const signer = s3Signer(credentials, "us-east-1", () => new Date("2026-10-09T13:14:43.000Z"));
    expect(signer.headerNames).toEqual(["authorization", "x-amz-date", "x-amz-content-sha256"]);
    expect(Object.keys(signer.sign(input)).sort()).toEqual(["authorization", "x-amz-content-sha256", "x-amz-date"]);
  });

  test("signs host, range, every x-amz-* header and its own two, never accept-encoding, over the sorted query", () => {
    const signer = s3Signer(credentials, "us-east-1", () => new Date("2026-10-09T13:14:43.000Z"));
    const signed = signer.sign(input);
    expect(signed["x-amz-date"]).toBe("20261009T131443Z");
    expect(signed["x-amz-content-sha256"]).toBe(EMPTY_PAYLOAD_SHA256);
    const expected = signatureV4(
      {
        method: "GET",
        canonicalUri: "/sales",
        canonicalQuery: "list-type=2&prefix=a",
        headers: {
          host: "127.0.0.1:9000",
          range: "bytes=0-9",
          "x-amz-checksum-mode": "ENABLED",
          "x-amz-content-sha256": EMPTY_PAYLOAD_SHA256,
          "x-amz-date": "20261009T131443Z",
        },
        payloadHash: EMPTY_PAYLOAD_SHA256,
      },
      credentials,
      { region: "us-east-1", service: "s3", amzDate: "20261009T131443Z" },
    );
    expect(signed.authorization).toBe(expected);
    expect(signed.authorization).toContain(
      `Credential=${credentials.accessKeyId}/20261009/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-checksum-mode;x-amz-content-sha256;x-amz-date, Signature=`,
    );
  });

  test("signs the hash of the bytes a request writes and their content type", () => {
    const signer = s3Signer(credentials, "us-east-1", () => new Date("2026-10-09T13:14:43.000Z"));
    const headers = { host: "127.0.0.1:9000", "content-type": "application/xml", "content-length": "3" };
    const signed = signer.sign({ ...input, method: "PUT", headers, bodyBytes: Buffer.from("abc") });
    // The SHA-256 of "abc", FIPS 180-2's first example.
    expect(signed["x-amz-content-sha256"]).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(signed.authorization).toContain(
      "SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=",
    );
  });

  test("signs the SHA-256 a write names as its checksum, so its bytes are hashed once", () => {
    const signer = s3Signer(credentials, "us-east-1", () => new Date("2026-10-09T13:14:43.000Z"));
    const write = { ...input, method: "PUT", bodyBytes: Buffer.from("abc") } as const;
    const named = (bytes: Uint8Array) =>
      signer.sign({ ...write, headers: { ...input.headers, "x-amz-checksum-sha256": sha256Checksum(bytes) } });
    expect(named(write.bodyBytes)["x-amz-content-sha256"]).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    // Taken as named: the server holds the bytes to it, so a digest of other bytes ends in a refusal.
    expect(named(Buffer.alloc(0))["x-amz-content-sha256"]).toBe(EMPTY_PAYLOAD_SHA256);
  });

  test("signs the If-Match of a ranged read, so nothing on the way can drop it unseen", () => {
    const signer = s3Signer(credentials, "us-east-1", () => new Date("2026-10-09T13:14:43.000Z"));
    const held = signer.sign({ ...input, headers: { ...input.headers, "if-match": '"e1"' } });
    expect(held.authorization).toContain("SignedHeaders=host;if-match;range;");
    const other = signer.sign({ ...input, headers: { ...input.headers, "if-match": '"e2"' } });
    expect(other.authorization).not.toBe(held.authorization);
  });

  test("signs the If-None-Match of a write, so nothing on the way can drop it unseen", () => {
    const signer = s3Signer(credentials, "us-east-1", () => new Date("2026-10-09T13:14:43.000Z"));
    const held = signer.sign({ ...input, method: "PUT", headers: { ...input.headers, "if-none-match": "*" } });
    expect(held.authorization).toContain("SignedHeaders=host;if-none-match;range;");
  });

  test("reads the clock at each sign, never at construction", () => {
    let reads = 0;
    const signer = s3Signer(credentials, "us-east-1", () => {
      reads += 1;
      return new Date(Date.UTC(2026, 9, 9, 13, 14, reads));
    });
    expect(reads).toBe(0);
    expect(signer.sign(input)["x-amz-date"]).toBe("20261009T131401Z");
    expect(signer.sign(input)["x-amz-date"]).toBe("20261009T131402Z");
  });

  test("a query pair with no = throws an Error naming the defect", () => {
    const signer = s3Signer(credentials, "us-east-1", () => new Date(0));
    expect(() => signer.sign({ ...input, query: "versions" })).toThrow(
      'The request query holds a pair with no "=", so it cannot be signed',
    );
  });
});
