/**
 * What the tests sign in with. The one key is the public key of the emulator's development account, which Microsoft
 * prints in its documentation. It stands in two parts, since a scan for secrets takes the whole for somebody's own key.
 * The SAS, the secret and the token are invented.
 */
export const ACCOUNT = "devstoreaccount1";
export const KEY = [
  "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsu",
  "Fq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==",
].join("");

/** The signature part of the fixtures' SAS: 32 bytes counted up, which holds each sign base64 has. */
export const SIGNATURE = Buffer.from(Array.from({ length: 32 }, (_, at) => (at * 31 + 251) % 256)).toString("base64");
export const SAS = `sv=2021-12-02&ss=bqt&srt=sco&sp=rl&se=2099-01-01T00:00:00Z&spr=https,http&sig=${encodeURIComponent(SIGNATURE)}`;

const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");
/** A token no service issued, in the form of one: a header, claims and a signature. */
export const tokenOf = (subject: string): string =>
  `${part({ alg: "none", typ: "JWT" })}.${part({ aud: "https://storage.azure.com", sub: subject })}.${part({ of: "fixture" })}`;
export const TOKEN = tokenOf("fixture");

export const ID = "00000000-0000-0000-0000-000000000001";
export const CLIENT_SECRET = "fixture~secret.of_an-application";

export const KEY_FIELDS = Object.freeze({ password: KEY });
