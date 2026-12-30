import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readKeyFile } from "../../src/google-credentials";
import { CLIENT_EMAIL, KEY_ID, keyFile, keyPair } from "../helpers/credentials";
import { failure } from "../helpers/failure";

const pem = (type: "rsa" | "ec", options: object, format: "pkcs8" | "pkcs1" | "sec1" = "pkcs8"): string =>
  (generateKeyPairSync as (type: string, options: object) => { privateKey: string })(type, {
    ...options,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: format, format: "pem" },
  }).privateKey;

test("a key file gives the account, the key's id and a key that signs", () => {
  const { clientEmail, keyId, key } = readKeyFile(`\n${keyFile()}\n`);
  expect({ clientEmail, keyId }).toEqual({ clientEmail: CLIENT_EMAIL, keyId: KEY_ID });
  expect(key.asymmetricKeyDetails?.modulusLength).toBe(2048);
});

test("a key file whose line ends a password box took out is read", () => {
  expect(readKeyFile(keyFile().replaceAll("\n", "")).clientEmail).toBe(CLIENT_EMAIL);
});

test.each(["\n", "\r\n"])("a key file that was pasted with the line ends of a narrow window is read: %j", (end) => {
  const [start, rest] = [keyFile().slice(0, 700), keyFile().slice(700)];
  expect(rest).toContain("-----END PRIVATE KEY-----");
  expect(readKeyFile(`${start}${end}${rest}`).clientEmail).toBe(CLIENT_EMAIL);
});

test("the other address Google wrote into key files is taken, and none is followed", () => {
  for (const uri of [undefined, "https://accounts.google.com/o/oauth2/token"]) {
    expect(readKeyFile(keyFile({ token_uri: uri })).clientEmail).toBe(CLIENT_EMAIL);
  }
});

const MARK = "MARKED-secret-0815";
const body = (text: string) => text.replaceAll(/-----[A-Z ]+-----|\s/g, "");
const WRONG: Readonly<Record<string, () => string>> = {
  nothing: () => "  ",
  "a text": () => `${MARK} is no key`,
  "an API key": () => `AIza${MARK}`,
  "an access token": () => `ya29.${MARK}`,
  "half a key file": () => keyFile().slice(0, 400),
  "the second half of a key file": () => keyFile().slice(400),
  "the private key alone": () => keyPair().privateKey,
  "a path": () => `/home/${MARK}/key.json`,
  "a list": () => `["${MARK}"]`,
  "JSON of something else": () => JSON.stringify({ name: MARK, password: MARK }),
  "an authorized user's file": () =>
    JSON.stringify({ type: "authorized_user", client_id: MARK, client_secret: MARK, refresh_token: MARK }),
  "a type with markup": () => keyFile({ type: `<b>${MARK}` }),
  "a client's file": () => JSON.stringify({ installed: { client_id: MARK, client_secret: MARK } }),
  "no client_email": () => keyFile({ client_email: undefined }),
  "a client_email that is none": () => keyFile({ client_email: `${MARK} with spaces` }),
  "no private_key": () => keyFile({ private_key: "" }),
  "a key id that is none": () => keyFile({ private_key_id: `${MARK}\n` }),
  "a token_uri of another host": () => keyFile({ token_uri: `https://${MARK}.example.org/token` }),
  "a token_uri that only begins as Google's": () => keyFile({ token_uri: "https://oauth2.googleapis.com/token/../x" }),
  "another universe": () => keyFile({ universe_domain: `${MARK}.example.org` }),
  "an RSA key of 1,024 bits": () => keyFile({ private_key: pem("rsa", { modulusLength: 1024 }) }),
  "an RSA key in PKCS #1": () => keyFile({ private_key: pem("rsa", { modulusLength: 2048 }, "pkcs1") }),
  "a key of a curve": () => keyFile({ private_key: pem("ec", { namedCurve: "P-256" }) }),
  "a broken key": () => keyFile({ private_key: keyPair().privateKey.replace(/\n.{20}/, "\n") }),
  "too long a text": () => keyFile({ note: "x".repeat(65_536) }),
};

describe("what is no service account's key", () => {
  test.each(Object.entries(WRONG))("%s is refused, and no piece of it is repeated", async (_what, paste) => {
    const text = paste();
    const { kind, message } = await failure(() => readKeyFile(text));
    expect(kind).toBe("config");
    expect(message).toEndWith("Nothing was sent.");
    expect(message).not.toContain(MARK);
    expect(message).not.toContain(CLIENT_EMAIL);
    // No run of twelve letters of the key, in whatever part of the paste it stood.
    const key = body(text);
    for (let at = 0; at + 12 <= Math.min(key.length, 4_000); at += 1) {
      const piece = key.slice(at, at + 12);
      if (/^[A-Za-z0-9+/]{12}$/.test(piece) && /\d/.test(piece)) expect(message).not.toContain(piece);
    }
  });

  test("a paste of another kind is told apart from a text that is no JSON", async () => {
    const said = async (what: string) => (await failure(() => readKeyFile((WRONG[what] as () => string)()))).message;
    expect(await said("half a key file")).toContain("not whole");
    expect(await said("an authorized user's file")).toContain("service account");
    expect(await said("an RSA key of 1,024 bits")).toContain("2048 bits");
  });
});
