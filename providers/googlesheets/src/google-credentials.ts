/**
 * The key a user pastes, with no Google SDK: the JSON of a service account's key file. Every address such a file names
 * is compared with Google's own and never followed, so the sign-in goes to one fixed address alone. No refusal repeats
 * a piece of the paste or the JSON parser's own message, whatever was pasted.
 *
 * The server's own identity is not read: no environment variable, no file and no metadata server.
 */
import { createPrivateKey, type KeyObject } from "node:crypto";
import { configError } from "./errors";
import { TOKEN_URL } from "./operations";

export interface ServiceAccountKey {
  readonly clientEmail: string;
  readonly keyId: string | undefined;
  readonly key: KeyObject;
}

/** The addresses Google itself has written into its files, now and before; each is compared and none is followed. */
const TOKEN_URIS: ReadonlySet<unknown> = new Set([
  undefined,
  TOKEN_URL,
  "https://accounts.google.com/o/oauth2/token",
  "https://www.googleapis.com/oauth2/v4/token",
]);
const UNIVERSE = "googleapis.com";
const EMAIL = /^[^\s@]{1,256}@[^\s@]{1,256}$/;
const KEY_ID = /^[\x21-\x7e]{1,256}$/;
/** What the browser's password box takes out of a pasted text; a key's own line ends are `\n` escapes and stay. */
const LINE_ENDS = /[\r\n]/g;
const MAX_LENGTH = 65_536;
const MIN_BITS = 2_048;

const PASTE =
  "Paste the whole content of the JSON key file of a service account, from the first { to the last }. Nothing was sent.";
const refuse = (sentence: string) => configError(`${sentence} ${PASTE}`);

const MISSING = "Service account key is empty.";
const TOO_LONG = "This text is too long to be a key file.";
const NOT_JSON = "This text is not the content of a key file.";
const CUT = "This text begins as a key file and is not whole.";
const OTHER_JSON = "This JSON is not the key of a service account.";
const FIELDS = "The key file needs client_email and private_key as Google wrote them.";
const TOKEN_URI = "The token_uri of this key file is not Google's.";
const ANOTHER_UNIVERSE = `The universe_domain of this key file is not ${UNIVERSE}.`;
const KEY_FORM = `The private_key of this key file is not an RSA key of ${MIN_BITS} bits or more in PKCS #8 form.`;

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

/** The key as RS256 takes it. */
function signingKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: pem, format: "pem", type: "pkcs8" });
  } catch {
    // The runtime's own message is dropped with its error: nothing says what it may quote.
    throw refuse(KEY_FORM);
  }
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (key.asymmetricKeyType !== "rsa" || bits < MIN_BITS) throw refuse(KEY_FORM);
  return key;
}

/** Reads the pasted text. */
export function readKeyFile(pasted: string): ServiceAccountKey {
  const text = pasted.trim();
  if (text === "") throw refuse(MISSING);
  if (text.length > MAX_LENGTH) throw refuse(TOO_LONG);
  let json: unknown;
  try {
    json = JSON.parse(text.replace(LINE_ENDS, ""));
  } catch {
    // The parser's message can quote the text around the fault, which may be part of the key.
    throw refuse(text.startsWith("{") ? CUT : NOT_JSON);
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw refuse(NOT_JSON);
  const { type, client_email, private_key, private_key_id, token_uri, universe_domain } = json as Record<
    string,
    unknown
  >;
  if (type !== "service_account") throw refuse(OTHER_JSON);
  if (!isText(client_email) || !EMAIL.test(client_email) || !isText(private_key)) throw refuse(FIELDS);
  if (private_key_id !== undefined && !(isText(private_key_id) && KEY_ID.test(private_key_id))) throw refuse(FIELDS);
  if (!TOKEN_URIS.has(token_uri)) throw refuse(TOKEN_URI);
  if (universe_domain !== undefined && universe_domain !== UNIVERSE) throw refuse(ANOTHER_UNIVERSE);
  // The PEM reader also takes a key in another form where the text says so, and only this one was read about.
  if (!private_key.includes("-----BEGIN PRIVATE KEY-----")) throw refuse(KEY_FORM);
  return { clientEmail: client_email, keyId: private_key_id, key: signingKey(private_key) };
}
