/** The two steps of the sign-in: the key that is taken, how the password goes back, and what is asked for. */
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import type { Answer } from "../../src/answers";
import { readAnswer } from "../../src/answers";
import { signIn, type SignInOptions } from "../../src/sign-in";
import { decrypted } from "../helpers/fake-exasol";

const pair = (modulusLength: number) =>
  generateKeyPairSync("rsa", {
    modulusLength,
    publicKeyEncoding: { type: "pkcs1", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
const KEYS = pair(1024);
const OPTIONS: SignInOptions = { user: "sys", password: "secret", schema: undefined, secretForms: [], commits: true };

const answer = (message: unknown): Answer => readAnswer(Buffer.from(JSON.stringify(message)));
const ok = (responseData: unknown) => ({ status: "ok", responseData });
const key = (publicKeyPem: unknown = KEYS.publicKey) => ok({ publicKeyPem });
const signedIn = (more: object = {}) => ok({ protocolVersion: 5, releaseVersion: "2026.2.0", ...more });

/** Signs in to a server that answers `steps`, and answers what it was sent. */
async function run(steps: readonly unknown[], options: Partial<SignInOptions> = {}) {
  const sent: Readonly<Record<string, unknown>>[] = [];
  const answers = [...steps];
  const result = await signIn(
    async (request) => {
      sent.push(request);
      return answer(answers.shift());
    },
    { ...OPTIONS, ...options },
  );
  return { sent, result };
}

test("asks for a key, and sends the password encrypted with it, in this order", async () => {
  const { sent, result } = await run([key(), signedIn()]);
  expect(sent[0]).toEqual({ command: "login", protocolVersion: 5 });
  const { password, ...rest } = sent[1]!;
  expect(rest).toEqual({ username: "sys", useCompression: false, clientName: "LibreDB Studio", attributes: {} });
  expect(sent).toHaveLength(2);
  expect(decrypted(String(password), KEYS.privateKey)).toBe("secret");
  expect(result).toEqual({ release: "2026.2.0", encrypted: String(password) });
});

test("states a schema and that nothing is committed only where it is so", async () => {
  const attributes = async (options: Partial<SignInOptions>) =>
    (await run([key(), signedIn()], options)).sent[1]!.attributes;
  expect(await attributes({ schema: "s" })).toEqual({ currentSchema: "s" });
  expect(await attributes({ commits: false })).toEqual({ autocommit: false });
});

describe("a password the key cannot take", () => {
  test.each([
    ["x".repeat(117), true],
    ["x".repeat(118), false],
    ["\u{1F511}".repeat(29), true],
    ["\u{1F511}".repeat(30), false],
  ])("is refused before it is sent (%#)", async (password, isTaken) => {
    const signing = run([key(), signedIn()], { password });
    if (isTaken) {
      expect(decrypted(String((await signing).sent[1]!.password), KEYS.privateKey)).toBe(password);
      return;
    }
    expect(await signing.catch((error: unknown) => error)).toMatchObject({ kind: "config" });
  });
});

describe("a key that is none", () => {
  test.each([
    ["no text", 5],
    ["no key", "-----BEGIN RSA PUBLIC KEY-----\nAAAA\n-----END RSA PUBLIC KEY-----"],
    ["an elliptic one", generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" })],
    ["one of 512 bits", pair(512).publicKey],
  ])("%s ends the sign-in", async (_, pem) => {
    expect(await run([key(pem)]).catch((error: unknown) => error)).toMatchObject({
      kind: "connection",
      message: "Exasol sent a message this package cannot read.",
    });
  });
});

describe("the protocol the server answers", () => {
  test.each([3, 4, 5])("%i is spoken", async (protocolVersion) => {
    await run([key(), signedIn({ protocolVersion })]);
  });

  test.each([
    [2, "This server speaks version 2 of the protocol; this package needs 3, which Exasol has since 7.1."],
    [6, "Exasol sent a message this package cannot read."],
    ["5", "Exasol sent a message this package cannot read."],
  ])("%j is not", async (protocolVersion, message) => {
    expect(await run([key(), signedIn({ protocolVersion })]).catch((error: unknown) => error)).toMatchObject({
      message,
    });
  });
});

test("a release that holds the password, as it is or as it was sent, is not kept", async () => {
  const sent: unknown[] = [];
  const steps = [() => key(), () => signedIn({ releaseVersion: `2026 ${String(sent[1])}` })];
  const { release } = await signIn(async ({ password }) => {
    sent.push(password);
    return answer(steps.shift()!());
  }, OPTIONS);
  expect(release).toStartWith("(the server's text was withheld");
  const plain = await run([key(), signedIn({ releaseVersion: "2026 secret" })], { secretForms: ["secret"] });
  expect(plain.result.release).toBe(release);
});

test("a server that names no release is signed in to", async () => {
  expect((await run([key(), signedIn({ releaseVersion: null })])).result.release).toBe("");
});

test("a refusal that repeats the encrypted password is not shown", async () => {
  let encrypted = "";
  const signing = signIn(async (request) => {
    if (request.command === "login") return answer(key());
    encrypted = String(request.password);
    return answer({ status: "error", exception: { sqlCode: "08004", text: `not taken: ${encrypted}` } });
  }, OPTIONS);
  const { message } = (await signing.catch((error: unknown) => error)) as Error;
  expect(encrypted).not.toBe("");
  expect(message).not.toContain(encrypted);
  expect(message).toStartWith("The server refused the sign-in.");
});
