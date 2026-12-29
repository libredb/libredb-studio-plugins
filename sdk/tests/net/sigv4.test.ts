/**
 * The signature held to the AWS Signature Version 4 test suite, all 24 vectors, the one with a session token among
 * them, and `sigV4Signer` held to what it takes from a request, to the service it is given, to the clock at send time
 * and to what it refuses. The suite's own key pair and token are AWS's published documentation examples, not credentials.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  createByteTransport,
  createTextTransport,
  httpOrigin,
  type SigningInput,
  type SigV4Credentials,
  sigV4Signer,
} from "@libredb/provider-sdk/net";
import { signatureV4 } from "../../src/net/sigv4";
import { closeAll, httpListener, jsonAnswer } from "../helpers/net-fixtures";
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

  // Each signature was computed from AWS's description of the algorithm by a script that shares nothing with this code.
  test.each<[string, Partial<SigningInput>, string, string]>([
    [
      "a GET of another path without a body",
      { method: "GET", path: "/index/_search", headers: { host: "127.0.0.1:8000" }, body: "" },
      "host;x-amz-date",
      "be11aace2cc3dfd62b35834a222ffc0a50fd71cf975da4c566c20a567d5b65cf",
    ],
    [
      "a POST whose text is past ASCII",
      { body: '{"Name":"Çağrı 東京 😀"}' },
      "content-type;host;x-amz-date;x-amz-target",
      "af51b1e19cf1be07d15114c5cf7c3fd488ec2917c94ec9927671595dc7146c52",
    ],
  ])("holds for %s", (_what, request, names, signature) => {
    expect(signerOf().sign({ ...input, ...request }).authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=FIXTUREKEYID/20261228/eu-west-1/service/aws4_request, SignedHeaders=${names}, Signature=${signature}`,
    );
  });

  test.each<[string, Partial<SigningInput>]>([
    ["a path with an encoded character", { path: "/a%20b" }],
    ["a path with a parenthesis", { path: "/a(b)" }],
    ["a path with an asterisk", { path: "/a*" }],
    ["a path past ASCII", { path: "/ç" }],
    ["a path that ends with a line feed", { path: "/a\n" }],
    ["a path without its slash", { path: "" }],
    ["a path of two slashes", { path: "//" }],
    ["a path with an empty segment", { path: "/a//b" }],
    ["a path with a dot segment", { path: "/a/./b" }],
    ["a path with a parent segment", { path: "/a/../b" }],
    ["a path that ends with a parent segment", { path: "/a/.." }],
    ["a query", { query: "a=1" }],
    ["a body of the byte transport", { method: "PUT", body: "", bodyBytes: Buffer.from("hello") }],
    ["an empty body of the byte transport", { method: "PUT", body: "", bodyBytes: new Uint8Array(0) }],
  ])("refuses %s, which it would sign wrongly", (_what, request) => {
    expect(() => signerOf().sign({ ...input, ...request })).toThrow(
      new TypeError("sigV4Signer signs a text request to a plain path without a query. Nothing was sent."),
    );
  });

  test("a refused request sends nothing over either transport, and frees its socket", async () => {
    const listener = await httpListener(jsonAnswer(200, "{}"));
    const refusal = (message: string) => new Error(message);
    const failures = {
      refusal,
      failure: (_kind: string, message: string) => refusal(message),
      unreachable: (endpoint: string) => refusal(endpoint),
    };
    const origin = httpOrigin("http", "127.0.0.1", listener.port, refusal);
    const options = { origin, tls: null, maxSockets: 1, headers: {}, lookup: () => null, failures, signer: signerOf() };
    const text = createTextTransport(options);
    const bytes = createByteTransport({ ...options, writeMethods: ["PUT"] });
    const bounds = { signal: AbortSignal.timeout(5_000), maxResponseBytes: 100 };
    const url = `http://127.0.0.1:${listener.port}/a`;
    const target = { path: "/a", query: "" };
    try {
      await expect(text.request({ ...bounds, method: "GET", url: `${url}?a=1` })).rejects.toThrow("sigV4Signer signs");
      const body = { bytes: Buffer.from("hello") };
      await expect(bytes.request({ ...bounds, method: "PUT", target, body })).rejects.toThrow("sigV4Signer signs");
      expect(listener.seen).toEqual([]);
      expect((await text.request({ ...bounds, method: "GET", url })).status).toBe(200);
      expect((await bytes.request({ ...bounds, method: "GET", target })).status).toBe(200);
    } finally {
      text.close();
      bytes.close();
      await closeAll();
    }
  });

  test.each([
    ["credentials.accessKeyId", { credentials: { ...keys, accessKeyId: "" } }],
    ["credentials.secretAccessKey", { credentials: { ...keys, secretAccessKey: "" } }],
    ["credentials.sessionToken", { credentials: { ...keys, sessionToken: "" } }],
    ["region", { region: "" }],
    ["service", { service: "" }],
  ])("an empty %s makes no signer, and the message names the option alone", (option, changed) => {
    const options = { credentials: keys, region: "eu-west-1", service: "service", clock: () => at(5) };
    expect(() => sigV4Signer({ ...options, ...changed })).toThrow(new TypeError(`sigV4Signer: ${option} is empty`));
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
