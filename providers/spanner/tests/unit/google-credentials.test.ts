/** What may be pasted as a credential, and that no address in it is followed and no secret of it repeated. */
import { describe, expect, test } from "bun:test";
import { CREDENTIAL_SENTENCES as S, parseGoogleCredential, secretsOf } from "../../src/google-credentials";
import {
  ACCESS_TOKEN,
  authorizedUser,
  CLIENT_EMAIL,
  CLIENT_SECRET,
  KEY_ID,
  keyPair,
  REFRESH_TOKEN,
  serviceAccount,
} from "../helpers/credentials";

const refused = (pasted: string): string => {
  try {
    parseGoogleCredential(pasted);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("the text was taken");
};

test("the three kinds are taken", () => {
  expect(parseGoogleCredential(serviceAccount())).toEqual({
    type: "service_account",
    clientEmail: CLIENT_EMAIL,
    privateKey: keyPair().privateKey,
    privateKeyId: KEY_ID,
  });
  expect(parseGoogleCredential(authorizedUser({ quota_project_id: "billed" }))).toMatchObject({
    type: "authorized_user",
    refreshToken: REFRESH_TOKEN,
    quotaProjectId: "billed",
  });
  expect(parseGoogleCredential(authorizedUser())).not.toHaveProperty("quotaProjectId");
  for (const pasted of [ACCESS_TOKEN, ` ${ACCESS_TOKEN}\n`, `Bearer ${ACCESS_TOKEN}`]) {
    expect(parseGoogleCredential(pasted)).toEqual({ type: "access_token", token: ACCESS_TOKEN });
  }
});

test("a key file whose line ends a password box took out is read", () => {
  const pretty = JSON.stringify(JSON.parse(serviceAccount()), null, 2);
  expect(parseGoogleCredential(pretty.replaceAll("\n", ""))).toMatchObject({ type: "service_account" });
  expect(parseGoogleCredential(pretty.replaceAll("\n", "\r\n"))).toMatchObject({ type: "service_account" });
});

test.each([
  ["", S.missing],
  ["short", S.notACredential],
  ["two words that are no token at all", S.notACredential],
  ["{", S.notJson],
  ["{}", S.noType],
  ['{"type":7}', S.noType],
  ['{"type":"external_account"}', S.unknownType("external_account")],
  ['{"type":"impersonated_service_account"}', S.unknownType("impersonated_service_account")],
  ['{"type":"<b>x</b>"}', S.unknownType("an unknown one")],
  ["x".repeat(65_537), S.tooLong],
])("%p is refused", (pasted, sentence) => {
  expect(refused(pasted)).toBe(sentence);
});

describe("a credential's own addresses", () => {
  test.each([
    "https://oauth2.example.com/token",
    "http://oauth2.googleapis.com/token",
    "https://oauth2.googleapis.com/token/",
    "https://oauth2.googleapis.com@example.com/token",
    "",
    null,
    7,
  ])("another token_uri, %p, is refused and not repeated", (token_uri) => {
    for (const file of [serviceAccount({ token_uri }), authorizedUser({ token_uri })]) {
      expect(refused(file)).toBe(S.tokenUri);
    }
  });

  test("another universe is refused", () => {
    expect(refused(serviceAccount({ universe_domain: "example.com" }))).toBe(S.universe);
    expect(parseGoogleCredential(serviceAccount({ universe_domain: "googleapis.com" })).type).toBe("service_account");
  });
});

test.each([
  [serviceAccount({ client_email: "" }), S.serviceAccountFields],
  [serviceAccount({ private_key: 1 }), S.serviceAccountFields],
  [serviceAccount({ private_key: "-----BEGIN RSA PRIVATE KEY-----" }), S.privateKeyShape],
  [authorizedUser({ client_secret: "" }), S.authorizedUserFields],
  [authorizedUser({ quota_project_id: "a b" }), S.quotaProject],
])("a file without what its kind needs is refused, case %#", (file, sentence) => {
  const said = refused(file);
  expect(said).toBe(sentence);
  for (const secret of [CLIENT_SECRET, REFRESH_TOKEN, KEY_ID]) expect(said).not.toContain(secret);
});

test("every secret of a credential is known in the forms a server could repeat", () => {
  const { privateKey } = keyPair();
  const forms = secretsOf(parseGoogleCredential(serviceAccount()));
  expect(forms).toContain(privateKey);
  expect(forms).toContain(privateKey.replace(/-----[A-Z ]+-----|\s/g, ""));
  expect(forms).toContain(KEY_ID);
  expect(secretsOf(parseGoogleCredential(authorizedUser()))).toEqual([CLIENT_SECRET, REFRESH_TOKEN]);
  expect(secretsOf(parseGoogleCredential(ACCESS_TOKEN))).toEqual([ACCESS_TOKEN]);
});
