/** The sign-in against proofs computed apart from this package, with a password, a salt and random bytes made up here. */
import { describe, expect, test } from "bun:test";
import { offer, prove } from "../../src/auth";
import { decodeFields } from "../../src/codec";
import { HanaError, MalformedError, SERVER_UNPROVEN } from "../../src/errors";
import { fieldList } from "../helpers/wire";

const PASSWORD = "made-up-Pass1";
const counting = (length: number): Buffer => Buffer.from(Array.from({ length }, (_, index) => index));
const SALT = counting(16);
const SERVER_KEY = counting(48);
const NONCE = Buffer.alloc(64, 7);

const VECTORS = {
  SCRAMSHA256: {
    client: "85edf1f171d0cc4b93aef74adeba64bb3e3a94e7aecdb27ba320cf42da0a8dcd",
    server: "",
  },
  SCRAMPBKDF2SHA256: {
    client: "77343307a46a703e4e1368a3d49cc0404d768b74b53ff974ffc1a6ac1b11861e",
    server: "3a8eba83a47cbd9276be365da1f1164c1fce4375377967cdcf99bf21009c0950",
  },
};

const part = (body: Buffer) => ({ kind: 33, attributes: 0, count: 1, body });
function count(iterations: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(iterations);
  return bytes;
}
const challenge = (method: string, ...asked: readonly Buffer[]) => part(fieldList(method, fieldList(...asked)));
const asked = (method: string) =>
  method === "SCRAMSHA256" ? challenge(method, SALT, SERVER_KEY) : challenge(method, SALT, SERVER_KEY, count(15_000));

test("both methods are offered, each with the random bytes, and never the password", () => {
  const { body } = offer("ALICE", NONCE);
  expect(decodeFields(body).map((field) => (field.equals(NONCE) ? "nonce" : field.toString()))).toEqual([
    "ALICE",
    "SCRAMPBKDF2SHA256",
    "nonce",
    "SCRAMSHA256",
    "nonce",
  ]);
});

describe.each(Object.entries(VECTORS))("%s", (method, { client, server }) => {
  test("proves the password as the reference computes it", async () => {
    const proof = await prove("ALICE", PASSWORD, NONCE, asked(method));
    const [user, name, given] = decodeFields(proof.part.body);
    expect([String(user), String(name), given?.toString("hex")]).toEqual(["ALICE", method, `000120${client}`]);
    const own = server === "" ? "" : fieldList(Buffer.from(server, "hex"));
    expect(() => proof.check(part(fieldList(method, own)))).not.toThrow();
  });
});

test("a server that proves nothing, another password or half of the proof is refused where the method has a proof", async () => {
  const proof = await prove("ALICE", PASSWORD, NONCE, asked("SCRAMPBKDF2SHA256"));
  const { server } = VECTORS.SCRAMPBKDF2SHA256;
  const wrong = [
    undefined,
    part(fieldList("SCRAMPBKDF2SHA256", "")),
    part(fieldList("SCRAMPBKDF2SHA256", fieldList(Buffer.alloc(32)))),
    part(fieldList("SCRAMPBKDF2SHA256", fieldList(Buffer.from(server, "hex").subarray(0, 16)))),
  ];
  for (const answer of wrong) expect(() => proof.check(answer)).toThrow(SERVER_UNPROVEN);
});

test("a method that was not offered, and a derivation outside the bounds, end the sign-in before anything is computed", async () => {
  const method = "SCRAMPBKDF2SHA256";
  const cases = {
    "another method": challenge("LDAP", SALT, SERVER_KEY),
    "a short salt": challenge(method, SALT.subarray(1), SERVER_KEY, count(15_000)),
    "a long salt": challenge(method, Buffer.alloc(65), SERVER_KEY, count(15_000)),
    "a short key": challenge(method, SALT, SERVER_KEY.subarray(0, 31), count(15_000)),
    "a long key": challenge(method, SALT, Buffer.alloc(65), count(15_000)),
    "no count": challenge(method, SALT, SERVER_KEY),
    "a count of one": challenge(method, SALT, SERVER_KEY, count(1)),
    "a low count": challenge(method, SALT, SERVER_KEY, count(999)),
    "a high count": challenge(method, SALT, SERVER_KEY, count(1_000_001)),
    "the highest count": challenge(method, SALT, SERVER_KEY, count(0xffffffff)),
    "one field": part(fieldList(method)),
    "a field more": part(fieldList(method, fieldList(SALT, SERVER_KEY, count(15_000)), "x")),
  };
  const started = performance.now();
  for (const [name, answer] of Object.entries(cases)) {
    // oxlint-disable-next-line no-await-in-loop -- each case is told by its name.
    const error = await prove("ALICE", PASSWORD, NONCE, answer).catch((thrown: unknown) => thrown);
    expect([name, error instanceof MalformedError, error instanceof HanaError]).toEqual([name, true, true]);
  }
  expect(performance.now() - started).toBeLessThan(500);
});
