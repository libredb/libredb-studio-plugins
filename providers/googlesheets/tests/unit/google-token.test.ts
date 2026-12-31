import { describe, expect, test } from "bun:test";
import { verify } from "node:crypto";
import { readKeyFile } from "../../src/google-credentials";
import { assertionOf, createTokens, readTokenAnswer } from "../../src/google-token";
import { CLIENT_EMAIL, KEY_ID, keyFile, keyPair } from "../helpers/credentials";
import { failure } from "../helpers/failure";

const KEY = readKeyFile(keyFile());
const NOW = Date.UTC(2026, 11, 30, 9, 0, 0, 250);
const live = () => new AbortController().signal;

test("the assertion is the one Google's page describes, signed with the key, and names nobody else", () => {
  const assertion = assertionOf(KEY, NOW);
  const [header, claims, signature] = assertion.split(".") as [string, string, string];
  const read = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
  expect(read(header)).toEqual({ alg: "RS256", typ: "JWT", kid: KEY_ID });
  const iat = Math.floor(NOW / 1_000);
  expect(read(claims)).toEqual({
    iss: CLIENT_EMAIL,
    scope: "https://www.googleapis.com/auth/spreadsheets.readonly",
    aud: "https://oauth2.googleapis.com/token",
    iat,
    exp: iat + 3_600,
  });
  const signed = Buffer.from(`${header}.${claims}`);
  expect(verify("sha256", signed, keyPair().publicKey, Buffer.from(signature, "base64url"))).toBe(true);
});

describe("the answer of the sign-in", () => {
  test("is a bearer token and its lifetime", () => {
    expect(readTokenAnswer({ access_token: "ya29.a", expires_in: 3_599, token_type: "Bearer" })).toEqual({
      token: "ya29.a",
      seconds: 3_599,
    });
  });

  test.each([
    ["no object", null],
    ["no token", { expires_in: 3_600, token_type: "Bearer" }],
    ["an empty token", { access_token: "", expires_in: 3_600, token_type: "Bearer" }],
    ["a token with a line end", { access_token: "a\r\nx: y", expires_in: 3_600, token_type: "Bearer" }],
    ["a token too long for a header", { access_token: "a".repeat(8_001), expires_in: 3_600, token_type: "Bearer" }],
    ["another kind of token", { access_token: "a", expires_in: 3_600, token_type: "MAC" }],
    ["no lifetime", { access_token: "a", token_type: "Bearer" }],
    ["a lifetime below zero", { access_token: "a", expires_in: -1, token_type: "Bearer" }],
    ["a lifetime of years", { access_token: "a", expires_in: 1e12, token_type: "Bearer" }],
  ])("with %s is not Google's", async (_what, body) => {
    expect((await failure(() => readTokenAnswer(body))).message).toContain(
      "did not answer as the Google Sheets API does",
    );
  });
});

/** Tokens over a clock the test moves, each request answered when the test lets it. */
function held() {
  const clock = { now: NOW };
  const asked: string[] = [];
  const waiting: ((answer: object) => void)[] = [];
  const tokens = createTokens({
    key: KEY,
    now: () => clock.now,
    ask: (assertion) => {
      asked.push(assertion);
      return new Promise((resolve) => waiting.push(resolve));
    },
  });
  const answer = (token: string) => waiting.shift()?.({ access_token: token, expires_in: 3_600, token_type: "Bearer" });
  return { clock, asked, tokens, answer };
}

describe("the token", () => {
  test("is asked for once by ten who wait, and renewed 60 seconds before its end", async () => {
    const { clock, asked, tokens, answer } = held();
    const all = Array.from({ length: 10 }, () => tokens.get(live()));
    answer("one");
    expect(new Set(await Promise.all(all))).toEqual(new Set(["one"]));
    clock.now += 3_539_999;
    expect(await tokens.get(live())).toBe("one");
    clock.now += 1;
    const renewed = tokens.get(live());
    answer("two");
    expect(await renewed).toBe("two");
    expect(asked).toHaveLength(2);
  });

  test("that was refused is dropped, and a newer one is not", async () => {
    const { asked, tokens, answer } = held();
    const first = tokens.get(live());
    answer("one");
    await first;
    tokens.forget("another");
    expect(await tokens.get(live())).toBe("one");
    tokens.forget("one");
    const second = tokens.get(live());
    answer("two");
    expect(await second).toBe("two");
    expect(asked).toHaveLength(2);
  });

  test("a caller that stops ends its own wait alone", async () => {
    const { asked, tokens, answer } = held();
    const stop = new AbortController();
    const stopped = failure(tokens.get(stop.signal));
    const other = tokens.get(live());
    stop.abort();
    expect((await stopped).kind).toBe("cancelled");
    answer("one");
    expect(await other).toBe("one");
    expect(asked).toHaveLength(1);
  });

  test("is not given out once the connection is closed", async () => {
    const { tokens, answer } = held();
    const waiting = failure(tokens.get(live()));
    tokens.close();
    answer("one");
    expect((await waiting).message).toContain("closed");
    expect((await failure(tokens.get(live()))).message).toContain("closed");
  });
});
