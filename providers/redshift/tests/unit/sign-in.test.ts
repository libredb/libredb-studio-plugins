/** The sign-in: every way the server can ask for the password, one attempt for each opening, and no secret in a word. */
import { describe, expect, spyOn, test } from "bun:test";
import { NO_ANSWER, RedshiftError } from "../../src/errors";
import { Session } from "../../src/session";
import { endpointAt, LOOPBACK_EGRESS, PASSWORD, USER } from "../helpers/endpoint";
import { DATABASE, type FakeOptions, fakeRedshift, type FakeServer } from "../helpers/fake-redshift";
import { failure, key, notice, ready, wants } from "../helpers/messages";
import { int32 } from "../../src/wire";

/** What one opening against a server of `options` came to, and what the server was sent. */
async function signIn(options: FakeOptions, password = PASSWORD): Promise<{ outcome: unknown; server: FakeServer }> {
  const server = await fakeRedshift(options);
  const signal = AbortSignal.timeout(5_000);
  const opening = Session.open(endpointAt(server.port, { password }), LOOPBACK_EGRESS, signal);
  const outcome = await opening.then(
    async (session) => {
      const { pid } = session;
      await session.leave();
      return { pid };
    },
    (error: unknown) => error,
  );
  await server.stop();
  return { outcome, server };
}

describe("a sign-in", () => {
  test("names the user, the database and how values are written", async () => {
    const { server } = await signIn({});
    expect(server.startups).toEqual([
      {
        user: USER,
        database: DATABASE,
        client_encoding: "UTF8",
        DateStyle: "ISO",
        extra_float_digits: "2",
        application_name: "LibreDB Studio",
      },
    ]);
  });

  test.each([
    ["password", "p"],
    ["md5", "p"],
    ["digest", "d"],
  ] as const)("answers a request for %s with one right message", async (auth, letter) => {
    const { outcome, server } = await signIn({ auth });
    expect(outcome).toEqual({ pid: 1_001 });
    expect(server.answers).toEqual([{ letter, right: true }]);
  });

  test.each(["password", "md5", "digest"] as const)("with a wrong %s is made once, and says why", async (auth) => {
    const { outcome, server } = await signIn({ auth }, "wrong");
    expect(outcome).toMatchObject({
      kind: "authentication",
      message: 'The server refused the sign-in: password authentication failed for user "alice"',
      facts: { sqlState: "28000" },
    });
    expect(server.connections.made).toBe(1);
    expect(server.answers).toHaveLength(1);
  });
});

test("every code but the ones it answers ends as an error of the call, and nothing is sent", async () => {
  const codes = [1, 2, 4, 6, 7, 8, 9, 10, 11, 12, 14, 15, 16, 17, 18, 19, 20, -1];
  const outcomes = await Promise.all(codes.map((code) => signIn({ auth: [wants(code)] })));
  for (const [index, { outcome, server }] of outcomes.entries()) {
    expect(outcome).toBeInstanceOf(RedshiftError);
    expect((outcome as RedshiftError).kind).toBe("authentication");
    if (![10, 14].includes(codes[index] as number)) {
      expect((outcome as RedshiftError).message).toContain(`code ${codes[index]}`);
    }
    expect(server.answers).toEqual([]);
  }
});

const salt = Buffer.alloc(16);
const digest = (...parts: readonly Buffer[]): Buffer[] => [wants(13, ...parts)];

test.each([
  ["a digest with a salt of 2 GiB", digest(int32(0), int32(0x7fffffff))],
  ["a digest with a salt below 0", digest(int32(0), int32(-1))],
  ["a digest with a salt longer than its message", digest(int32(0), int32(17), salt)],
  ["a digest with more behind it", digest(int32(0), int32(16), salt, int32(16), salt, int32(1))],
  ["an MD5 salt of three bytes", [wants(5, Buffer.alloc(3))]],
  ["a request with no code", [Buffer.from("R\0\0\0\x04", "latin1")]],
  ["a key before the sign-in is accepted", [key(1, 2)]],
  ["ready before the sign-in is accepted", [ready("I")]],
  ["ready in a transaction", [wants(0), ready("T")]],
  ["a second key", [wants(0), key(1, 2), key(1, 2)]],
  ["a second acceptance", [wants(0), wants(0)]],
  ["the answer of a web server", [Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n")]],
  ["a row", [Buffer.from("D\0\0\0\x06\0\0", "latin1")]],
])("%s is not the protocol", async (_name, auth) => {
  const { outcome, server } = await signIn({ auth });
  expect(outcome).toMatchObject({ name: "MalformedError", kind: "connection" });
  expect(server.answers).toEqual([]);
});

test("an algorithm of the digest that is not known is refused by its code", async () => {
  const { outcome, server } = await signIn({ auth: digest(int32(1), int32(16), salt, int32(16), salt) });
  expect(outcome).toMatchObject({ kind: "authentication" });
  expect(server.answers).toEqual([]);
});

test("the nonce of a digest is a new one each time", async () => {
  const [one, other] = await Promise.all([signIn({ auth: "digest" }), signIn({ auth: "digest" })]);
  const nonces = [one, other].map(({ server }) => server.digests[0]?.subarray(-16).toString("hex"));
  expect(nonces[0]).toHaveLength(32);
  expect(nonces[0]).not.toBe(nonces[1]);
});

test("a server that asks a second time is told nothing more", async () => {
  const { outcome, server } = await signIn({ auth: [wants(3), wants(3)] });
  expect(outcome).toMatchObject({ message: "The server asked for the password a second time." });
  expect(server.answers.length).toBeLessThanOrEqual(1);
});

test("a server that closes the connection, a missing database and a busy server are told apart", async () => {
  const closed = await signIn({ auth: [failure("57P03", "the cluster is starting")] });
  expect(closed.outcome).toMatchObject({ kind: "connection", message: "the cluster is starting" });
  const missing = await signIn({ auth: [failure("3D000", 'database "dev" does not exist')] });
  expect(missing.outcome).toMatchObject({ kind: "config", message: "The server has no database dev." });
  const accepted = await signIn({ auth: [notice("hello"), wants(0), ready("I")] });
  expect(accepted.outcome).toEqual({ pid: undefined });
});

test("the SHA-256 form of the password comes back in no error", async () => {
  // SHA-256 of the password of the tests and a salt of 16 zero bytes.
  const stored = "fa5c3b6c7e009cfe4efee30e19ed75a8aeae32437e3903297f11c1d261cd8378";
  const auth = [...digest(int32(0), int32(16), salt, int32(16), salt), failure("28000", `denied ${stored}`)];
  const { outcome } = await signIn({ auth });
  expect((outcome as Error).message).toContain("withheld");
  expect((outcome as Error).message).not.toContain(stored);
});

test("no form of the password that was sent, and no answer made of it, comes back in an error", async () => {
  const forms = [PASSWORD, Buffer.from(PASSWORD).toString("base64")];
  for (const form of forms) {
    // oxlint-disable-next-line no-await-in-loop -- one server after another.
    const { outcome } = await signIn({ auth: [failure("28000", `denied ${form}`)] });
    expect((outcome as Error).message).toContain("withheld");
    expect((outcome as Error).message).not.toContain(form);
  }
});

test("a server that takes the connection and says nothing is given up after 20 seconds", async () => {
  const original = setTimeout;
  const clock = spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, ms?: number) =>
    original(work, ms === 20_000 ? 20 : ms)) as typeof setTimeout);
  const { outcome } = await signIn({ greeting: [] }).finally(() => clock.mockRestore());
  expect(outcome).toMatchObject({ kind: "connection", message: NO_ANSWER });
});
