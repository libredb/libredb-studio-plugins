import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { awsSigner, canonicalRequest, signatureOf } from "../../src/sigv4";

/** The key pair of AWS's own published signatures, in two pieces. */
const PUBLISHED = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: ["wJalrXUtnFEMI/K7MDENG", "bPxRfiCYEXAMPLEKEY"].join("+"),
};
const SCOPE = { region: "us-east-1", service: "service" };
const DATE = "20150830T123600Z";

test("AWS's published signature for a query whose pairs are out of order", () => {
  const headers = { host: "example.amazonaws.com", "x-amz-date": DATE };
  const { text } = canonicalRequest({ method: "GET", path: "/", query: "Param2=value2&Param1=value1" }, headers);
  expect(signatureOf(text, PUBLISHED, SCOPE, DATE).signature).toBe(
    "b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500",
  );
});

test("the path is encoded once more than it is sent", () => {
  const input = { method: "GET", path: "/iceberg/v1/arn%3Aaws/namespaces/a%1Fb/tables/c", query: "" } as const;
  expect(canonicalRequest(input, {}).text.split("\n")[1]).toBe("/iceberg/v1/arn%253Aaws/namespaces/a%251Fb/tables/c");
});

test("the query is sorted by name, a name before the longer one that begins with it", () => {
  const query = "pageToken=&pageSize=1&page=b&page=a";
  expect(canonicalRequest({ method: "GET", path: "/", query }, {}).text.split("\n")[2]).toBe(
    "page=a&page=b&pageSize=1&pageToken=",
  );
});

test("the signer sends the date, the hash of nothing and the session token, and signs each of them", () => {
  const keys = { ...PUBLISHED, sessionToken: "temporary/one==" };
  const { headerNames, sign } = awsSigner(keys, { region: "eu-west-1", service: "glue" }, () => new Date(0));
  const input = {
    method: "GET",
    host: "glue.eu-west-1.amazonaws.com",
    path: "/iceberg/v1/config",
    query: "",
    headers: { accept: "application/json" },
    body: "",
  } as const;
  const sent = sign(input);
  expect(Object.keys(sent).sort()).toEqual([...headerNames].sort());
  expect(sent["x-amz-date"]).toBe("19700101T000000Z");
  expect(sent["x-amz-content-sha256"]).toBe(createHash("sha256").digest("hex"));
  expect(sent["x-amz-security-token"]).toBe("temporary/one==");
  expect(sent.authorization).toStartWith(
    "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/19700101/eu-west-1/glue/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=",
  );
  expect(JSON.stringify(sent)).not.toContain(PUBLISHED.secretAccessKey);
});

test("without a session token no header names one", () => {
  expect(awsSigner(PUBLISHED, SCOPE).headerNames).not.toContain("x-amz-security-token");
});
