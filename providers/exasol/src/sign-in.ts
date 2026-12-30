/**
 * The two steps of the server's sign-in: it answers a key, and the password goes back encrypted with it. The key has
 * no part in what keeps the password safe on its way, which is the verified TLS around it.
 */
import { constants, createPublicKey, type KeyObject, publicEncrypt } from "node:crypto";
import { type Answer, countOf } from "./answers";
import type { ConnectionOptions } from "./connection-options";
import { configError, connectionError, type ExasolError, unreadable } from "./errors";
import { signInRefusalOf } from "./refusals";
import { serverText } from "./server-text";

/** The protocol asked for, which the server answers with the newest of its own up to it. */
const PROTOCOL = 5;
const OLDEST_PROTOCOL = 3;
const MIN_KEY_BITS = 1_024;
const MAX_KEY_BITS = 8_192;
/** What PKCS#1 v1.5 adds to a text at the least. */
const PADDING_BYTES = 11;

export interface SignedIn {
  /** The server's release as it names it, such as 2026.2.0, or an empty text. */
  readonly release: string;
  /** The password as it was sent. */
  readonly encrypted: string;
}

export interface SignInOptions extends Pick<ConnectionOptions, "user" | "password" | "schema" | "secretForms"> {
  /** Whether each statement of the session is committed as it ends. */
  readonly commits: boolean;
}

/** Sends one request and answers what the server says to it. */
type Ask = (request: Readonly<Record<string, unknown>>) => Promise<Answer>;

function keyOf(pem: unknown): KeyObject {
  if (typeof pem !== "string") throw unreadable();
  let key: KeyObject;
  try {
    key = createPublicKey(pem);
  } catch {
    throw unreadable();
  }
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (key.asymmetricKeyType !== "rsa" || bits < MIN_KEY_BITS || bits > MAX_KEY_BITS) throw unreadable();
  return key;
}

function encryptedPassword(password: string, key: KeyObject): string {
  const bytes = Buffer.from(password, "utf8");
  const most = Math.ceil(key.asymmetricKeyDetails!.modulusLength! / 8) - PADDING_BYTES;
  if (bytes.length > most) {
    throw configError(
      `This password has ${bytes.length} bytes, and the server's key takes ${most}. Nothing of it was sent.`,
    );
  }
  return publicEncrypt({ key, padding: constants.RSA_PKCS1_PADDING }, bytes).toString("base64");
}

function tooOld(version: number): ExasolError {
  return connectionError(
    `This server speaks version ${version} of the protocol; this package needs ${OLDEST_PROTOCOL}, which Exasol has since 7.1.`,
  );
}

export async function signIn(ask: Ask, options: SignInOptions): Promise<SignedIn> {
  const { user, password, schema, commits, secretForms } = options;
  const asked = await ask({ command: "login", protocolVersion: PROTOCOL });
  if ("failure" in asked) throw signInRefusalOf(asked.failure, { schema, secretForms });
  const encrypted = encryptedPassword(password, keyOf(asked.members.publicKeyPem));
  const answer = await ask({
    username: user,
    password: encrypted,
    useCompression: false,
    clientName: "LibreDB Studio",
    attributes: {
      ...(schema === undefined ? {} : { currentSchema: schema }),
      ...(commits ? {} : { autocommit: false }),
    },
  });
  const allForms = [...secretForms, encrypted];
  if ("failure" in answer) throw signInRefusalOf(answer.failure, { schema, secretForms: allForms });
  const { protocolVersion, releaseVersion } = answer.members;
  const version = countOf(protocolVersion);
  if (version === undefined || version > PROTOCOL) throw unreadable();
  if (version < OLDEST_PROTOCOL) throw tooOld(version);
  return { release: typeof releaseVersion === "string" ? serverText(releaseVersion, allForms) : "", encrypted };
}
