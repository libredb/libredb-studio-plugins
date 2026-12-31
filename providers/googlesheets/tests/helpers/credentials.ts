/** A connection no Google account stands behind. The key is made when a test asks for it and never stored. */
import { generateKeyPairSync } from "node:crypto";

export const CLIENT_EMAIL = "reader@test-project-4711.iam.gserviceaccount.com";
const PROJECT = "test-project-4711";
export const KEY_ID = "0123456789abcdef0123456789abcdef01234567";
export const SPREADSHEET_ID = "made_Spreadsheet-Id_for_the_tests_0123456789";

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

/** The content of a key file, in the form Google writes one. */
export const keyFile = (changes: object = {}): string =>
  JSON.stringify(
    {
      type: "service_account",
      project_id: PROJECT,
      private_key_id: KEY_ID,
      private_key: keyPair().privateKey,
      client_email: CLIENT_EMAIL,
      client_id: "100000000000000000001",
      auth_uri: "https://accounts.google.com/o/oauth2/auth",
      token_uri: "https://oauth2.googleapis.com/token",
      auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
      client_x509_cert_url: `https://www.googleapis.com/robot/v1/metadata/x509/${encodeURIComponent(CLIENT_EMAIL)}`,
      universe_domain: "googleapis.com",
      ...changes,
    },
    null,
    2,
  );

export const fields = (changes: Readonly<Record<string, string>> = {}) => ({
  database: `https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/edit?gid=0#gid=0`,
  password: keyFile(),
  ...changes,
});
