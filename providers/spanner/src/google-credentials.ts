/**
 * The credential a user pastes, with no Google SDK: the JSON of a service account key, an authorized user's JSON or an
 * access token. Every address such a JSON names is compared with Google's own and never followed, so a token request
 * can go to one fixed address alone. No refusal repeats a key, a secret, a token or the JSON parser's own message.
 *
 * The server's own identity is not read here: no environment variable, no file and no metadata server.
 */
import { configError, type SpannerError } from "./errors";

export type GoogleCredentials =
  | {
      readonly type: "service_account";
      readonly clientEmail: string;
      readonly privateKey: string;
      readonly privateKeyId?: string;
    }
  | {
      readonly type: "authorized_user";
      readonly clientId: string;
      readonly clientSecret: string;
      readonly refreshToken: string;
      /** The project the calls are counted for, sent as `x-goog-user-project`. */
      readonly quotaProjectId?: string;
    }
  /** Pasted as it is: about an hour of life and no renewal. */
  | { readonly type: "access_token"; readonly token: string };

/** The only address a credential is exchanged at. */
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
/** The addresses Google itself has written into its files, now and before; each is compared and none is followed. */
const TOKEN_URIS: ReadonlySet<unknown> = new Set([
  undefined,
  GOOGLE_TOKEN_URL,
  "https://accounts.google.com/o/oauth2/token",
  "https://www.googleapis.com/oauth2/v4/token",
]);
const UNIVERSE = "googleapis.com";

const PEM_BEGIN = "-----BEGIN PRIVATE KEY-----";
const PEM_END = "-----END PRIVATE KEY-----";
/** One unbroken run of the characters Google's tokens are made of. */
const ACCESS_TOKEN = /^[\w.~+/=-]{20,8192}$/;
/** A type safe to quote back: a credential's type name, never markup or a long text. */
const TYPE_NAME = /^[a-z][a-z_]{0,63}$/;
const QUOTA_PROJECT = /^[a-z][a-z0-9:.-]{0,200}$/i;
/** What the browser's password box takes out of a pasted text; a key's own line ends are `\n` escapes and stay. */
const LINE_ENDS = /[\r\n]/g;
const MAX_LENGTH = 65_536;

const PASTE = "Use a service account key, an authorized user's file or an access token. Nothing was sent.";
export const CREDENTIAL_SENTENCES = Object.freeze({
  missing: "Paste the JSON of a service account key, or an access token. Nothing was sent.",
  tooLong: `This text is too long to be a credential. ${PASTE}`,
  notACredential: `This text is no credential the package knows. ${PASTE}`,
  notJson: `This text begins as JSON and is not valid JSON. ${PASTE}`,
  noType: `This JSON names no type of credential. ${PASTE}`,
  unknownType: (type: string) => `This kind of credential (${type}) is not supported here. ${PASTE}`,
  serviceAccountFields:
    "The service account key needs client_email and private_key as texts that are not empty. Nothing was sent.",
  privateKeyShape: `The private_key of the service account key is not a PKCS #8 key in PEM form (${PEM_BEGIN}). Nothing was sent.`,
  authorizedUserFields:
    "The authorized user's file needs client_id, client_secret and refresh_token as texts that are not empty. Nothing was sent.",
  tokenUri: `The token_uri of this credential is not Google's. A credential is sent to ${GOOGLE_TOKEN_URL} and nowhere else. Nothing was sent.`,
  universe: `The universe_domain of this credential is not ${UNIVERSE}, the only one the package reaches. Nothing was sent.`,
  quotaProject: "The quota_project_id of the authorized user's file is not a project ID. Nothing was sent.",
});
const S = CREDENTIAL_SENTENCES;

type Json = Readonly<Record<string, unknown>>;

const refuse = (sentence: string): SpannerError => configError(sentence);
const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

function serviceAccount(json: Json): GoogleCredentials {
  const { client_email: clientEmail, private_key: privateKey, private_key_id: privateKeyId } = json;
  if (!isText(clientEmail) || !isText(privateKey)) throw refuse(S.serviceAccountFields);
  if (!privateKey.includes(PEM_BEGIN) || !privateKey.includes(PEM_END)) throw refuse(S.privateKeyShape);
  return { type: "service_account", clientEmail, privateKey, ...(isText(privateKeyId) ? { privateKeyId } : {}) };
}

function authorizedUser(json: Json): GoogleCredentials {
  const { client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken } = json;
  if (!isText(clientId) || !isText(clientSecret) || !isText(refreshToken)) throw refuse(S.authorizedUserFields);
  const quota = json.quota_project_id;
  if (quota === undefined) return { type: "authorized_user", clientId, clientSecret, refreshToken };
  if (typeof quota !== "string" || !QUOTA_PROJECT.test(quota)) throw refuse(S.quotaProject);
  return { type: "authorized_user", clientId, clientSecret, refreshToken, quotaProjectId: quota };
}

const KINDS: ReadonlyMap<unknown, (json: Json) => GoogleCredentials> = new Map([
  ["service_account", serviceAccount],
  ["authorized_user", authorizedUser],
]);

/** Reads the pasted text. */
export function parseGoogleCredential(pasted: string): GoogleCredentials {
  const text = pasted.trim();
  if (text === "") throw refuse(S.missing);
  if (text.length > MAX_LENGTH) throw refuse(S.tooLong);
  if (!text.startsWith("{")) {
    const token = text.replace(/^Bearer +/i, "");
    if (!ACCESS_TOKEN.test(token)) throw refuse(S.notACredential);
    return { type: "access_token", token };
  }
  let json: Json;
  try {
    json = JSON.parse(text.replace(LINE_ENDS, "")) as Json;
  } catch {
    // The parser's message can quote the text around the fault, which may be part of the key.
    throw refuse(S.notJson);
  }
  const { type } = json;
  if (!isText(type)) throw refuse(S.noType);
  const read = KINDS.get(type);
  if (read === undefined) throw refuse(S.unknownType(TYPE_NAME.test(type) ? type : "an unknown one"));
  if (!TOKEN_URIS.has(json.token_uri)) throw refuse(S.tokenUri);
  if (json.universe_domain !== undefined && json.universe_domain !== UNIVERSE) throw refuse(S.universe);
  return read(json);
}

/** The secrets a credential holds, each as a server could repeat it. */
export function secretsOf(credentials: GoogleCredentials): readonly string[] {
  switch (credentials.type) {
    case "access_token":
      return [credentials.token];
    case "service_account": {
      const { privateKey, privateKeyId } = credentials;
      const body = privateKey.replace(/-----[A-Z ]+-----/g, "");
      // The key as the file holds it, without its last line end, and as the base64 between its two frame lines.
      const forms = [privateKey, privateKey.trim(), body.trim(), body.replace(/\s/g, "")];
      return [...new Set([...forms, ...(privateKeyId === undefined ? [] : [privateKeyId])])];
    }
    case "authorized_user":
      return [credentials.clientSecret, credentials.refreshToken];
  }
}
