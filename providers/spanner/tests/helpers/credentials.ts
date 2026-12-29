/** Credentials no Google ever issued. The key of a service account is made when a test asks for it. */
import { generateKeyPairSync } from "node:crypto";

export const CLIENT_EMAIL = "reader@test-project.iam.gserviceaccount.com";
export const KEY_ID = "0123456789abcdef0123456789abcdef01234567";
export const ACCESS_TOKEN = "ya29.fixture-access-token_0123456789";
export const REFRESH_TOKEN = "1//fixture-refresh-token-0123456789";
export const CLIENT_SECRET = "fixture-client-secret-0123456789";

let made: { readonly privateKey: string; readonly publicKey: string } | undefined;

/** One RSA key pair of this process, as PEM. */
export function keyPair() {
  made ??= generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return made;
}

export const serviceAccount = (changes: object = {}): string =>
  JSON.stringify({
    type: "service_account",
    project_id: "test-project",
    private_key_id: KEY_ID,
    private_key: keyPair().privateKey,
    client_email: CLIENT_EMAIL,
    token_uri: "https://oauth2.googleapis.com/token",
    ...changes,
  });

export const authorizedUser = (changes: object = {}): string =>
  JSON.stringify({
    type: "authorized_user",
    client_id: "client.apps.googleusercontent.com",
    client_secret: CLIENT_SECRET,
    refresh_token: REFRESH_TOKEN,
    ...changes,
  });
