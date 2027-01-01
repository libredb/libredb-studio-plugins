/**
 * AWS Signature Version 4 for a request that has no body, as AWS Glue and Amazon S3 Tables ask for it, and a catalog
 * that takes the access keys of its store. The secret access key signs and is never sent.
 *
 * Every service but Amazon S3 wants the path encoded once more than it is sent. The pairs of the query are sorted here,
 * and the transport sends them in the order they came in.
 */
import { createHash, createHmac } from "node:crypto";
import type { RequestSigner, SigningInput } from "@libredb/provider-sdk/net";

const ALGORITHM = "AWS4-HMAC-SHA256";

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const NO_BODY = sha256("");

export interface AwsKeys {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

/** What a signature is good for beside its day. */
export interface SigningScope {
  readonly region: string;
  readonly service: string;
}

const hmac = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data, "utf8").digest();

/** `2027-01-01T13:12:10.284Z` as `20270101T131210Z`. */
const amzDateOf = (date: Date): string => date.toISOString().replace(/[-:]|\.\d{3}/g, "");

/** The order of the bytes of ASCII texts. */
const inOrder = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** The pairs by their name and then by their value, each of which is encoded already. */
function sortedQuery(query: string): string {
  const pairs = query.split("&").map((pair) => [pair.slice(0, pair.indexOf("=")), pair] as const);
  return pairs
    .sort(([left, one], [right, other]) => inOrder(left, right) || inOrder(one, other))
    .map(([, pair]) => pair)
    .join("&");
}

/** What is signed of a request. Its path holds no character but those that stay as they are, `/` and `%`. */
export function canonicalRequest(
  { method, path, query }: Pick<SigningInput, "method" | "path" | "query">,
  headers: Readonly<Record<string, string>>,
): { readonly text: string; readonly signedNames: string } {
  const names = Object.keys(headers).sort(inOrder);
  const signedNames = names.join(";");
  const lines = names.map((name) => `${name}:${headers[name]}\n`).join("");
  const text = [method, path.replaceAll("%", "%25"), sortedQuery(query), lines, signedNames, NO_BODY].join("\n");
  return { text, signedNames };
}

/** The signature of a canonical request, at the time `date`. */
export function signatureOf(
  text: string,
  { secretAccessKey }: Pick<AwsKeys, "secretAccessKey">,
  { region, service }: SigningScope,
  date: string,
): { readonly signature: string; readonly scope: string } {
  const parts = [date.slice(0, 8), region, service, "aws4_request"];
  const scope = parts.join("/");
  const key = parts.reduce<string | Buffer>(hmac, `AWS4${secretAccessKey}`);
  return { scope, signature: hmac(key, [ALGORITHM, date, scope, sha256(text)].join("\n")).toString("hex") };
}

/** The signer of one connection. It reads the clock as a request is sent, so one that waited has a date of its own. */
export function awsSigner(keys: AwsKeys, signedFor: SigningScope, now: () => Date = () => new Date()): RequestSigner {
  const { accessKeyId, sessionToken } = keys;
  const token: Readonly<Record<string, string>> =
    sessionToken === undefined ? {} : { "x-amz-security-token": sessionToken };
  return {
    headerNames: ["authorization", "x-amz-date", "x-amz-content-sha256", ...Object.keys(token)],
    sign(input) {
      const date = amzDateOf(now());
      const own = { "x-amz-date": date, "x-amz-content-sha256": NO_BODY, ...token };
      const { text, signedNames } = canonicalRequest(input, { host: input.host, ...own });
      const { scope, signature } = signatureOf(text, keys, signedFor, date);
      const authorization = `${ALGORITHM} Credential=${accessKeyId}/${scope}, SignedHeaders=${signedNames}, Signature=${signature}`;
      return { authorization, ...own };
    },
  };
}
