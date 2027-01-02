/** Whether an answer holds what the connection signs in with, and that an ordinary one is not taken for one that does. */
import { expect, test } from "bun:test";
import { holdsSecret } from "../../src/held-secret";

const part = (claims: object) => Buffer.from(JSON.stringify(claims)).toString("base64url");
const HEAD = part({ alg: "RS256", kid: "made-up-key", typ: "JWT" });
const TOKEN = `${HEAD}.${part({ sub: "made-up-client" })}.${"c2lnbmF0dXJl".repeat(4)}`;

test("a token is found as it is, in an address and in base64", () => {
  for (const form of [TOKEN, encodeURIComponent(TOKEN), Buffer.from(`x:${TOKEN}`).toString("base64")]) {
    expect(holdsSecret(JSON.stringify({ note: form }), [TOKEN])).toBe(true);
  }
});

test("a part of a token alone is no secret, since each token of one issuer begins as the others do", () => {
  const other = `${HEAD}.${part({ sub: "somebody-else" })}.${"b3RoZXI=".repeat(4)}`;
  expect(holdsSecret(JSON.stringify({ note: other }), [TOKEN])).toBe(false);
});

test("a secret that ordinary answers hold by chance is not searched for", () => {
  expect(holdsSecret(JSON.stringify({ PatientName: "secret" }), ["secret"])).toBe(false);
});
