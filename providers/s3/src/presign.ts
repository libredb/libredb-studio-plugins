/**
 * Sharing links, `aws s3 presign`: a URL that reads one object without a key until it expires, signed here with the
 * connection's key pair and never sent, logged or kept by the package.
 *
 * A link is a credential of its own, so a connection makes one only where its Sharing links field is `allow`
 * (`linkKeys`), and never where it could not work: with no key pair there is nothing to sign with, and through an SSH
 * tunnel the address the link would name is one whoever opens it has no tunnel to.
 *
 * It is a GET of the object's own path, its signature in the query (SigV4's query form) over the Host header alone, since
 * whoever opens the link sends no header of Studio's. The host is the endpoint's as a URL writes it, lower case and the
 * scheme's own port left out, because that is what a browser and curl send.
 */
import { type S3ConnectionOptions, s3EndpointText } from "./connection-options";
import { s3Query } from "./encoding";
import { amzDateOf, credentialScopeOf, type S3SigningKeys, SIGV4_ALGORITHM, signatureOf } from "./sigv4";

const NOTHING_SENT = "Nothing was sent.";

export const S3_LINK_SENTENCES = Object.freeze({
  notAllowed: `This connection makes no sharing links: whoever holds one reads the object without a key until it expires, so Studio makes one only where Sharing links is Allowed on the connection. ${NOTHING_SENT}`,
  unsigned: `This connection has no access key, so there is nothing to sign a link with. ${NOTHING_SENT}`,
  tunnelled: (endpoint: string): string =>
    `This connection goes through an SSH tunnel, and a link would name ${endpoint}, which whoever opens it would have to reach without the tunnel, so Studio makes none. ${NOTHING_SENT}`,
});

/** The key pair a connection signs its links with, or the sentence that says why it makes none. */
export function linkKeys(options: S3ConnectionOptions): S3SigningKeys | string {
  if (!options.sharingLinks) return S3_LINK_SENTENCES.notAllowed;
  if (options.credentials === null) return S3_LINK_SENTENCES.unsigned;
  if (options.tunnelled) return S3_LINK_SENTENCES.tunnelled(s3EndpointText(options));
  return options.credentials;
}

/** The object a link is to read, from when and for how long. */
export interface S3LinkRequest {
  /** `scheme://host:port`, as `s3EndpointText` writes it. */
  readonly endpoint: string;
  /** The object's path, already encoded (`objectPath`). */
  readonly path: string;
  readonly expiresInSeconds: number;
  readonly signedAt: Date;
}

export interface S3Link {
  readonly url: string;
  /** The address the URL names: its scheme, host and port. */
  readonly origin: string;
  /** The last instant the link works at, by the server's clock, in ISO 8601 UTC. */
  readonly expiresAt: string;
}

/** The link to one object, signed with `keys` for `region`. */
export function presignedGet(link: S3LinkRequest, keys: S3SigningKeys, region: string): S3Link {
  const { origin, host } = new URL(link.endpoint);
  // A signature's date carries whole seconds, and its life is counted from it.
  const signedAt = Math.floor(link.signedAt.getTime() / 1_000) * 1_000;
  const scope = { region, service: "s3", amzDate: amzDateOf(new Date(signedAt)) };
  const query = s3Query([
    ["X-Amz-Algorithm", SIGV4_ALGORITHM],
    ["X-Amz-Credential", `${keys.accessKeyId}/${credentialScopeOf(scope)}`],
    ["X-Amz-Date", scope.amzDate],
    ["X-Amz-Expires", String(link.expiresInSeconds)],
    ["X-Amz-SignedHeaders", "host"],
  ]);
  const signature = signatureOf(
    {
      method: "GET",
      canonicalUri: link.path,
      canonicalQuery: query,
      headers: { host },
      payloadHash: "UNSIGNED-PAYLOAD",
    },
    keys,
    scope,
  );
  return {
    url: `${origin}${link.path}?${query}&X-Amz-Signature=${signature}`,
    origin,
    expiresAt: new Date(signedAt + link.expiresInSeconds * 1_000).toISOString(),
  };
}
