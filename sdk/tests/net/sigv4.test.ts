/**
 * The signature held to the AWS Signature Version 4 test suite, all 24 vectors, the one with a session token among
 * them, and `sigV4Signer` held to the headers it signs, to the service it is given and to the clock at send time. The
 * suite's own key pair and token are AWS's published documentation examples, not credentials.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { type SigningInput, type SigV4Credentials, sigV4Signer } from "@libredb/provider-sdk/net";
import { signatureV4 } from "../../src/net/sigv4";
import suite from "./fixtures/sigv4-suite.json" with { type: "json" };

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

describe("the signer of a request", () => {
  const SECRET = "fixture-secret/Kq7+vN2xWb8";
  const TOKEN = "fixture-session-token/Zr5+Lm9pTd3cYh6==";
  const keys: SigV4Credentials = { accessKeyId: "FIXTUREKEYID", secretAccessKey: SECRET };
  const input: SigningInput = {
    method: "POST",
    host: "127.0.0.1:8000",
    path: "/",
    query: "",
    headers: Object.freeze({
      host: "127.0.0.1:8000",
      "accept-encoding": "identity",
      "content-length": "2",
      "content-type": "application/x-amz-json-1.1",
      "user-agent": "LibreDB-Studio",
      "x-amz-target": "Service_20260101.List",
    }),
    body: "{}",
  };
  const at = (seconds: number) => new Date(Date.UTC(2026, 11, 28, 13, 14, seconds, 987));
  const signerOf = (credentials = keys, service = "service") =>
    sigV4Signer({ credentials, region: "eu-west-1", service, clock: () => at(5) });

  test("signs the content type, the host, the date and the target for its service, over the body's hash", () => {
    const sent = signerOf(keys, "another").sign(input);
    const headers = {
      "content-type": "application/x-amz-json-1.1",
      host: "127.0.0.1:8000",
      "x-amz-date": "20261228T131405Z",
      "x-amz-target": "Service_20260101.List",
    };
    const canonical = { method: "POST", canonicalUri: "/", canonicalQuery: "", headers, payloadHash: sha256("{}") };
    const scope = { region: "eu-west-1", service: "another", amzDate: "20261228T131405Z" };
    expect(sent).toEqual({ "x-amz-date": "20261228T131405Z", authorization: signatureV4(canonical, keys, scope) });
    expect(sent.authorization).toStartWith(
      "AWS4-HMAC-SHA256 Credential=FIXTUREKEYID/20261228/eu-west-1/another/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-target, Signature=",
    );
  });

  test("a session token is sent and signed, and the secret key is in no header", () => {
    const signer = signerOf({ ...keys, sessionToken: TOKEN });
    const sent = signer.sign(input);
    expect(sent["x-amz-security-token"]).toBe(TOKEN);
    expect(sent.authorization).toContain(
      "SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target,",
    );
    expect([...signer.headerNames].sort()).toEqual(["authorization", "x-amz-date", "x-amz-security-token"]);
    expect(JSON.stringify(sent)).not.toContain(SECRET);
  });

  test("a run of spaces in a header is signed as one, and none at its ends", () => {
    const signedWith = (target: string) =>
      signerOf().sign({ ...input, headers: { ...input.headers, "x-amz-target": target } }).authorization;
    expect(signedWith("  a   b  c ")).toBe(signedWith("a b c"));
    expect(signedWith("a b c")).not.toBe(signedWith("abc"));
  });

  test("a request without a content type is signed without one", () => {
    const { "content-type": _left, ...headers } = input.headers;
    expect(signerOf().sign({ ...input, headers, body: "" }).authorization).toContain(
      "SignedHeaders=host;x-amz-date;x-amz-target,",
    );
  });

  test("the clock is read when a request is sent, not when the signer is made", () => {
    let reads = 0;
    const clock = () => at((reads += 1));
    const signer = sigV4Signer({ credentials: keys, region: "us-east-1", service: "service", clock });
    expect(reads).toBe(0);
    expect(signer.sign(input)["x-amz-date"]).toBe("20261228T131401Z");
    expect(signer.sign(input)["x-amz-date"]).toBe("20261228T131402Z");
  });
});
