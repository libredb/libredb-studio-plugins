/**
 * The answer to a SASL challenge by DIGEST-MD5, as RFC 2831 describes it for the quality "auth" and one round, and the
 * proof of the server that it knows the password as well.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { SignIn } from "./connection-options";
import { ZookeeperError } from "./errors";

export interface SaslResponse {
  readonly token: Buffer;
  /** Whether the server's last token shows that it knows the password. */
  proves(last: Buffer): boolean;
}

/** What a test fixes, so that the example of the RFC can be computed. */
export interface Fixed {
  readonly uri?: string;
  readonly nonce?: string;
}

const MAX_CHALLENGE = 4_096;
/** The service and the host a server of ZooKeeper knows itself by, whatever its address. */
const URI = "zookeeper/zk-sasl-md5";
const COUNT = "00000001";
const DIRECTIVE = /[\s,]*([a-z-]+)=(?:"((?:[^"\\]|\\.)*)"|([^\s",]+))\s*(?=,|$)/y;
const ONCE: ReadonlySet<string> = new Set(["realm", "nonce", "charset", "algorithm"]);
const PROOF = /^rspauth=([0-9a-f]{32})$/;

const UNREADABLE = "The server's challenge is not one of DIGEST-MD5, so it cannot be answered.";

function unreadable(): ZookeeperError {
  return new ZookeeperError("authentication", UNREADABLE);
}

/** The members of a challenge by name. One that may stand once and stands twice says two things, so it is refused. */
function readChallenge(challenge: Buffer): ReadonlyMap<string, string> {
  if (challenge.length > MAX_CHALLENGE) throw unreadable();
  const text = challenge.toString("utf8");
  const members = new Map<string, string>();
  let at = 0;
  while (at < text.length) {
    DIRECTIVE.lastIndex = at;
    const found = DIRECTIVE.exec(text);
    if (found === null) throw unreadable();
    at = DIRECTIVE.lastIndex;
    const [, name = "", quoted, plain = ""] = found;
    if (members.has(name) && ONCE.has(name)) throw unreadable();
    members.set(name, quoted?.replaceAll(/\\(.)/g, "$1") ?? plain);
  }
  return members;
}

/** RFC 2831 prescribes MD5 for this sign-in, and the server takes no other. Nothing is stored with it. */
function md5(...parts: readonly (string | Buffer)[]): Buffer {
  const hash = createHash("md5");
  for (const part of parts) hash.update(part);
  return hash.digest();
}

/** A text as it is hashed: in ISO 8859-1 where that writes every character of it, otherwise in UTF-8. */
const hashed = (text: string): Buffer => Buffer.from(text, /^[\0-\xff]*$/.test(text) ? "latin1" : "utf8");
const quoted = (text: string): string => `"${text.replaceAll(/["\\]/g, "\\$&")}"`;

/** Answers `challenge` for `signIn`. */
export function respond(
  challenge: Buffer,
  { user, password }: Pick<SignIn, "user" | "password">,
  { uri = URI, nonce: own = randomBytes(16).toString("hex") }: Fixed = {},
): SaslResponse {
  const members = readChallenge(challenge);
  const nonce = members.get("nonce");
  const realm = members.get("realm") ?? "";
  if (nonce === undefined || nonce === "" || members.get("algorithm") !== "md5-sess") throw unreadable();
  const secret = md5(hashed(user), ":", hashed(realm), ":", hashed(password));
  const session = md5(secret, `:${nonce}:${own}`).toString("hex");
  const proof = (method: string): string =>
    md5(`${session}:${nonce}:${COUNT}:${own}:auth:${md5(`${method}:${uri}`).toString("hex")}`).toString("hex");
  const response = [
    "charset=utf-8",
    `username=${quoted(user)}`,
    `realm=${quoted(realm)}`,
    `nonce=${quoted(nonce)}`,
    `nc=${COUNT}`,
    `cnonce=${quoted(own)}`,
    `digest-uri=${quoted(uri)}`,
    "maxbuf=65536",
    `response=${proof("AUTHENTICATE")}`,
    "qop=auth",
  ];
  const expected = Buffer.from(proof(""));
  return {
    token: Buffer.from(response.join(","), "utf8"),
    proves(last) {
      const given = PROOF.exec(last.subarray(0, MAX_CHALLENGE).toString("latin1"))?.[1];
      return given !== undefined && timingSafeEqual(Buffer.from(given), expected);
    },
  };
}
