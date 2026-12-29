/**
 * AWS Signature Version 4 for the text transport: the signing function, held to AWS's published suite, and the
 * `RequestSigner` of a service whose requests name their operation in an `x-amz-*` header and carry a text body.
 *
 * The canonical request is the method, the URI, the query, `name:value\n` per sorted header, the signed header list and
 * the payload hash, joined by "\n"; the string to sign is the algorithm, the date, the scope and the hex SHA-256 of
 * the canonical request; the key is HMAC("AWS4" + secret, date), then region, service and `aws4_request`.
 *
 * Only the keys a caller passes sign: this module reads no environment variable, no file and no instance metadata.
 */
import { createHash, createHmac } from "node:crypto";
import type { RequestSigner } from "./headers";

const ALGORITHM = "AWS4-HMAC-SHA256";

export interface SigV4Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** Present with temporary credentials alone; sent as a header, unlike the secret key. */
  readonly sessionToken?: string;
}

interface CanonicalRequest {
  readonly method: string;
  /** Both already encoded, and the query sorted. */
  readonly canonicalUri: string;
  readonly canonicalQuery: string;
  /** Lower-case names. */
  readonly headers: Readonly<Record<string, string>>;
  readonly payloadHash: string;
}

interface SigningScope {
  readonly region: string;
  readonly service: string;
  /** YYYYMMDDTHHMMSSZ */
  readonly amzDate: string;
}

const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const hmac = (key: string | Buffer, text: string): Buffer => createHmac("sha256", key).update(text, "utf8").digest();
/** A header value as SigV4 canonicalises it: each run of white space as one space, and none at the ends. */
const canonicalValue = (value: string): string => value.replace(/\s+/g, " ").trim();

/** YYYYMMDDTHHMMSSZ in UTC. */
function amzDateOf(date: Date): string {
  return date.toISOString().replace(/[-:]|\.\d{3}/g, "");
}

/** The Authorization header's value for a canonical request. */
export function signatureV4(request: CanonicalRequest, keys: SigV4Credentials, scope: SigningScope): string {
  const { method, canonicalUri, canonicalQuery, headers, payloadHash } = request;
  const day = scope.amzDate.slice(0, 8);
  // The default sort is by code unit, the byte order SigV4 asks for.
  const names = Object.keys(headers).sort();
  const lines = names.map((name) => `${name}:${canonicalValue(headers[name] as string)}\n`).join("");
  const canonical = [method, canonicalUri, canonicalQuery, lines, names.join(";"), payloadHash].join("\n");
  const credentialScope = `${day}/${scope.region}/${scope.service}/aws4_request`;
  const toSign = [ALGORITHM, scope.amzDate, credentialScope, sha256Hex(canonical)].join("\n");
  const key = [scope.region, scope.service, "aws4_request"].reduce(hmac, hmac(`AWS4${keys.secretAccessKey}`, day));
  const signature = hmac(key, toSign).toString("hex");
  return `${ALGORITHM} Credential=${keys.accessKeyId}/${credentialScope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
}

interface SigV4SignerOptions {
  readonly credentials: SigV4Credentials;
  readonly region: string;
  /** The service's name in the credential scope. */
  readonly service: string;
  readonly clock: () => Date;
}

/**
 * A path every service reads as it is sent. Most take an empty segment, `.` and `..` out of it and encode it once more,
 * so it holds none of those, and only characters that the encoding leaves as they are.
 */
const PLAIN_PATH = /^(?!.*\/(?:\.{0,2}\/|\.{1,2}$))\/[A-Za-z0-9._~/-]*$/;
const NOT_SIGNED = "sigV4Signer signs a text request to a plain path without a query. Nothing was sent.";

/**
 * The signer of one connection's requests on the text transport: Host, Content-Type and every `x-amz-*` header a
 * request carries are signed with its text.
 *
 * What it would sign wrongly it refuses with a TypeError, which ends that request before anything of it is sent, since
 * the service would blame the key: a path with a character outside `A-Z a-z 0-9 . _ ~ / -` or with an empty segment,
 * `.` or `..` in it, a query, and a body of the byte transport. An option left empty is a TypeError when the signer is
 * made, which names the option alone.
 */
export function sigV4Signer({ credentials, region, service, clock }: SigV4SignerOptions): RequestSigner {
  const { accessKeyId, secretAccessKey, sessionToken } = credentials;
  for (const [option, value] of Object.entries({
    "credentials.accessKeyId": accessKeyId,
    "credentials.secretAccessKey": secretAccessKey,
    "credentials.sessionToken": sessionToken,
    region,
    service,
  })) {
    if (value === "") throw new TypeError(`sigV4Signer: ${option} is empty`);
  }
  const token: Readonly<Record<string, string>> =
    sessionToken === undefined ? {} : { "x-amz-security-token": sessionToken };
  return {
    headerNames: ["authorization", "x-amz-date", ...Object.keys(token)],
    sign({ method, host, path, query, headers, body, bodyBytes }) {
      if (!PLAIN_PATH.test(path) || query !== "" || bodyBytes !== undefined) throw new TypeError(NOT_SIGNED);
      // Read when the request leaves the queue, so one that waited is not signed with a stale date.
      const amzDate = amzDateOf(clock());
      const added = { "x-amz-date": amzDate, ...token };
      const carried = Object.entries(headers).filter(([name]) => name === "content-type" || name.startsWith("x-amz-"));
      const canonical = {
        method,
        canonicalUri: path,
        canonicalQuery: "",
        headers: { ...Object.fromEntries(carried), host, ...added },
        payloadHash: sha256Hex(body),
      };
      return { ...added, authorization: signatureV4(canonical, credentials, { region, service, amzDate }) };
    },
  };
}
