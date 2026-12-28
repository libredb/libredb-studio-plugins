/**
 * The sign-in, SCRAM over SHA-256 in the two forms SAP HANA has: the client proves that it knows the password and never
 * sends it. `SCRAMPBKDF2SHA256` derives the key with PBKDF2 and has the server prove itself too, which is checked;
 * `SCRAMSHA256` derives it with one HMAC, and its server proves nothing.
 *
 * What the server states of the derivation is held to bounds before anything is computed from it, and the computing
 * runs off the main thread, so no server makes Studio count for it.
 */
import { createHash, createHmac, pbkdf2, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { type AnswerPart, decodeFields, encodeFields, PART, type RequestPart } from "./codec";
import { authenticationError, MalformedError, SERVER_UNPROVEN } from "./errors";

const derive = promisify(pbkdf2);

export const NONCE_BYTES = 64;
const METHODS = ["SCRAMPBKDF2SHA256", "SCRAMSHA256"] as const;
type Method = (typeof METHODS)[number];

const SALT_BYTES = { least: 16, most: 64 };
const SERVER_KEY_BYTES = { least: 32, most: 64 };
export const ITERATIONS = { least: 1_000, most: 1_000_000 };
const HASH_BYTES = 32;

const sha256 = (bytes: Buffer): Buffer => createHash("sha256").update(bytes).digest();
const hmac = (key: Buffer, ...parts: readonly Buffer[]): Buffer => {
  const mac = createHmac("sha256", key);
  for (const part of parts) mac.update(part);
  return mac.digest();
};

function within(length: number, { least, most }: { readonly least: number; readonly most: number }): void {
  if (length < least || length > most) throw new MalformedError();
}

function authenticationPart(fields: readonly (Buffer | string)[]): RequestPart {
  return { kind: PART.authentication, count: 1, body: encodeFields(fields) };
}

/** Offers both methods, each with the client's random bytes. */
export function offer(user: string, nonce: Buffer): RequestPart {
  return authenticationPart([user, ...METHODS.flatMap((method) => [method, nonce])]);
}

/** What the server chose and asks. */
interface Challenge {
  readonly method: Method;
  readonly salt: Buffer;
  readonly serverKey: Buffer;
  readonly iterations: number;
}

function readChallenge(part: AnswerPart): Challenge {
  const [name, asked, ...rest] = decodeFields(part.body);
  if (name === undefined || asked === undefined || rest.length > 0) throw new MalformedError();
  const method = METHODS.find((each) => name.equals(Buffer.from(each)));
  if (method === undefined) throw new MalformedError();
  const [salt, serverKey, count] = decodeFields(asked);
  if (salt === undefined || serverKey === undefined) throw new MalformedError();
  within(salt.length, SALT_BYTES);
  within(serverKey.length, SERVER_KEY_BYTES);
  if (method === "SCRAMSHA256") return { method, salt, serverKey, iterations: 1 };
  if (count?.length !== 4) throw new MalformedError();
  const iterations = count.readUInt32BE(0);
  within(iterations, ITERATIONS);
  return { method, salt, serverKey, iterations };
}

/** The client's answer to a challenge. */
export interface Proof {
  readonly part: RequestPart;
  /** Checks what the server answered to it. @throws {HanaError} Where the server did not prove itself. */
  check(part: AnswerPart | undefined): void;
}

export async function prove(user: string, password: string, nonce: Buffer, asked: AnswerPart): Promise<Proof> {
  const { method, salt, serverKey, iterations } = readChallenge(asked);
  const secret = Buffer.from(password, "utf8");
  const salted =
    method === "SCRAMSHA256" ? hmac(secret, salt) : await derive(secret, salt, iterations, HASH_BYTES, "sha256");
  const key = sha256(salted);
  const signature = hmac(sha256(key), salt, serverKey, nonce);
  const proof = Buffer.from(key.map((byte, index) => byte ^ (signature[index] as number)));
  return {
    part: authenticationPart([user, method, Buffer.concat([Buffer.from([0, 1, HASH_BYTES]), proof])]),
    check(part) {
      if (method === "SCRAMSHA256") return;
      const expected = hmac(hmac(salted, salt), nonce, salt, serverKey);
      if (!proves(part, expected)) throw authenticationError(SERVER_UNPROVEN);
    },
  };
}

/** Whether the server's last word is `expected`: a list of one field behind the method's name. */
function proves(part: AnswerPart | undefined, expected: Buffer): boolean {
  const answered = part === undefined ? undefined : decodeFields(part.body)[1];
  if (answered === undefined || answered.length === 0) return false;
  const proof = decodeFields(answered)[0];
  return proof !== undefined && proof.length === expected.length && timingSafeEqual(proof, expected);
}
