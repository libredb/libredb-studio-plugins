/** The sign-in: one request to Google's fixed address, a signed assertion, and one cached token for all who wait. */
import { describe, expect, test } from "bun:test";
import { createVerify } from "node:crypto";
import { GOOGLE_TOKEN_URL, parseGoogleCredential, secretsOf } from "../../src/google-credentials";
import { createTokenSource, SCOPES } from "../../src/google-token-source";
import { createSecrets } from "../../src/secrets";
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
import { passThroughEgress } from "../helpers/egress";
import { FakeTokenEndpoint, type TokenAnswer, tokenOf } from "../helpers/fake-token-endpoint";

const never = new AbortController().signal;

function source(pasted: string, answer: (nth: number) => TokenAnswer | Promise<TokenAnswer> = tokenOf) {
  const endpoint = new FakeTokenEndpoint(answer);
  const credentials = parseGoogleCredential(pasted);
  const clock = { now: 1_800_000_000_000 };
  const secrets = createSecrets(secretsOf(credentials));
  const tokens = createTokenSource({
    credentials,
    secrets,
    lookup: passThroughEgress().lookup as never,
    createTransport: endpoint.createTransport,
    now: () => clock.now,
  });
  return { endpoint, tokens, clock, secrets };
}

const read = (part: string | undefined) => JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8"));

test("a service account's key signs an assertion for Google's address and the two scopes", async () => {
  const { endpoint, tokens, clock } = source(serviceAccount());
  expect(await tokens.token(never)).toBe("ya29.made-token-number-1");
  expect(endpoint.built).toHaveLength(1);
  expect(endpoint.built[0]).toMatchObject({
    origin: { host: "oauth2.googleapis.com", port: 443 },
    tls: { rejectUnauthorized: true },
    refusesUpgrade: true,
  });
  const [sent] = endpoint.requests;
  expect(sent).toMatchObject({ method: "POST", url: GOOGLE_TOKEN_URL });
  const { grant_type, assertion } = (sent as { form: Record<string, string> }).form;
  expect(grant_type).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
  const [header, claims, signature] = (assertion ?? "").split(".");
  expect(read(header)).toEqual({ alg: "RS256", typ: "JWT", kid: KEY_ID });
  const issued = clock.now / 1_000;
  expect(read(claims)).toEqual({
    scope: SCOPES,
    iss: CLIENT_EMAIL,
    aud: GOOGLE_TOKEN_URL,
    iat: issued,
    exp: issued + 3600,
  });
  const verify = createVerify("sha256").update(`${header}.${claims}`);
  expect(verify.verify(keyPair().publicKey, signature ?? "", "base64url")).toBe(true);
});

test("an authorized user's file sends its refresh token to the same address", async () => {
  const { endpoint, tokens } = source(authorizedUser());
  await tokens.token(never);
  expect(endpoint.requests[0]).toMatchObject({
    url: GOOGLE_TOKEN_URL,
    form: {
      grant_type: "refresh_token",
      client_id: "client.apps.googleusercontent.com",
      client_secret: CLIENT_SECRET,
      refresh_token: REFRESH_TOKEN,
    },
  });
});

test("a pasted token is used as it is, and never renewed", async () => {
  const { endpoint, tokens } = source(ACCESS_TOKEN);
  expect(await tokens.token(never)).toBe(ACCESS_TOKEN);
  expect(tokens.forget(ACCESS_TOKEN)).toBe(false);
  tokens.close();
  expect(endpoint.built).toEqual([]);
});

test("one request serves all who wait, and a token is renewed a minute before its end", async () => {
  const { endpoint, tokens, clock } = source(serviceAccount());
  const all = await Promise.all(Array.from({ length: 5 }, () => tokens.token(never)));
  expect(new Set(all).size).toBe(1);
  clock.now += 3_539_000;
  await tokens.token(never);
  expect(endpoint.requests).toHaveLength(1);
  clock.now += 1_000;
  expect(await tokens.token(never)).toBe("ya29.made-token-number-2");
});

test("a token that was refused is dropped, and another one is left alone", async () => {
  const { endpoint, tokens } = source(serviceAccount());
  const token = await tokens.token(never);
  expect(tokens.forget("another")).toBe(true);
  await tokens.token(never);
  expect(endpoint.requests).toHaveLength(1);
  tokens.forget(token);
  expect(await tokens.token(never)).not.toBe(token);
});

describe("a refused sign-in", () => {
  test("says what Google says, and is asked again the next time", async () => {
    const { tokens } = source(serviceAccount(), (nth) =>
      nth === 1
        ? { status: 400, body: { error: "invalid_grant", error_description: "Invalid JWT Signature." } }
        : tokenOf(nth),
    );
    await expect(tokens.token(never)).rejects.toMatchObject({
      kind: "authentication",
      message: expect.stringMatching(/^Google refused this credential\..* Invalid JWT Signature\.$/),
    });
    await Bun.sleep(1);
    expect(await tokens.token(never)).toBe("ya29.made-token-number-2");
  });

  test.each([REFRESH_TOKEN, CLIENT_SECRET, encodeURIComponent(REFRESH_TOKEN)])(
    "that repeats a secret does not carry it on, %#",
    async (secret) => {
      const { tokens } = source(authorizedUser(), () => ({ status: 401, body: { error: `bad ${secret} here` } }));
      const error = (await tokens.token(never).catch((thrown: unknown) => thrown)) as Error;
      expect(error.message).toStartWith("Google refused this credential.");
      expect(error.message).not.toContain(secret);
    },
  );

  test("that repeats the assertion does not carry it on", async () => {
    let assertion = "";
    const { tokens, endpoint } = source(serviceAccount(), () => {
      ({ assertion = "" } = (endpoint.requests[0] as unknown as { form: Record<string, string> }).form);
      return { status: 400, body: { error: assertion } };
    });
    const error = (await tokens.token(never).catch((thrown: unknown) => thrown)) as Error;
    expect(assertion.length).toBeGreaterThan(100);
    expect(error.message).not.toContain(assertion.slice(0, 60));
  });

  test.each([
    [{ status: 503, body: "<html>" }, "Google's sign-in address answered with status 503."],
    [{ body: "no json" }, "Google's sign-in address answered without a token."],
    [{ body: { access_token: "a b" } }, "Google's sign-in address answered without a token."],
    [{ body: "null" }, "Google's sign-in address answered without a token."],
  ])("%j is a failure of the connection", async (answer, message) => {
    const { tokens } = source(serviceAccount(), () => answer);
    await expect(tokens.token(never)).rejects.toMatchObject({ kind: "connection", message });
  });
});

test("a key that is no RSA key of 2048 bits is refused before anything is sent", async () => {
  const { privateKey } = keyPair();
  const broken = privateKey.replace(/\n[A-Za-z0-9+/=]+\n/, "\nAAAA\n");
  const { tokens, endpoint } = source(serviceAccount({ private_key: broken }));
  await expect(tokens.token(never)).rejects.toMatchObject({ kind: "config" });
  expect(endpoint.requests).toEqual([]);
});

test("a caller that goes leaves the request to the others, and a close ends it", async () => {
  const gate = Promise.withResolvers<TokenAnswer>();
  const { tokens, endpoint } = source(serviceAccount(), () => gate.promise);
  const caller = new AbortController();
  const gone = tokens.token(caller.signal);
  const stays = tokens.token(never);
  caller.abort();
  await expect(gone).rejects.toMatchObject({ message: expect.stringContaining("The request was cancelled") });
  gate.resolve(tokenOf(1));
  expect(await stays).toBe("ya29.made-token-number-1");
  tokens.close();
  expect(endpoint.closed).toBe(1);
  await expect(tokens.token(never)).rejects.toMatchObject({
    message: expect.stringContaining("The connection was closed."),
  });
});

test("a token that was made is withheld from a server's text, the last four of them", async () => {
  const { tokens, secrets, endpoint } = source(serviceAccount());
  const token = await tokens.token(never);
  expect(secrets.clean(`refused ${token}`)).not.toContain(token);
  // The signed assertion is as good as a token for an hour. Its header carries the key's id, a secret of its own, so
  // the claims and the signature are asked about without it.
  const { assertion = "" } = (endpoint.requests[0]?.form ?? {}) as { readonly assertion?: string };
  const [, claims = "", signature = ""] = assertion.split(".");
  expect(signature).not.toBe("");
  for (const part of [assertion, claims, signature]) expect(secrets.clean(`refused ${part}`)).not.toContain(part);
});
