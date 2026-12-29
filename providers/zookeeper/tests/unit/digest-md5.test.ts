/** The answer to a SASL challenge: the example of RFC 2831, the characters of a password, and what is no challenge. */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { respond } from "../../src/digest-md5";
import { ZookeeperError } from "../../src/errors";

const RFC = 'realm="elwood.innosoft.com",nonce="OA6MG9tEQGm2hh",qop="auth",algorithm=md5-sess,charset=utf-8';
/** What the server of that example answers at the end, as the RFC prints it. */
const PROOF = "ea40f60335c427b5527b84dbabcdfffd";
const chris = { user: "chris", password: "secret" };
const fixed = { uri: "imap/elwood.innosoft.com", nonce: "OA6MHXh6VqTrRk" };
const answer = (challenge: string, signIn = chris) => respond(Buffer.from(challenge), signIn, fixed);

test("the example of the RFC is answered as there, and its proof is taken", () => {
  const { token, proves } = answer(RFC);
  expect(token.toString()).toBe(
    'charset=utf-8,username="chris",realm="elwood.innosoft.com",nonce="OA6MG9tEQGm2hh",nc=00000001,cnonce="OA6MHXh6VqTrRk",digest-uri="imap/elwood.innosoft.com",maxbuf=65536,response=d388dad90d4bbd760a152321f2143af7,qop=auth',
  );
  expect(proves(Buffer.from(`rspauth=${PROOF}`))).toBe(true);
  for (const last of [
    `rspauth=${PROOF.slice(0, -1)}e`,
    `rspauth=${PROOF},`,
    "rspauth=",
    "",
    `xrspauth=${PROOF}`,
  ]) {
    expect(proves(Buffer.from(last))).toBe(false);
  }
});

test("the answer names ZooKeeper's service, and a new nonce each time", () => {
  const [first, second] = [respond(Buffer.from(RFC), chris), respond(Buffer.from(RFC), chris)];
  expect(first.token.toString()).toContain('digest-uri="zookeeper/zk-sasl-md5"');
  expect(first.token.equals(second.token)).toBe(false);
});

describe("a user and a password", () => {
  const md5 = (...parts: (string | Buffer)[]) => {
    const hash = createHash("md5");
    for (const part of parts) hash.update(part);
    return hash.digest();
  };
  const expected = (user: Buffer, password: Buffer): string => {
    const secret = md5(user, ":elwood.innosoft.com:", password);
    const session = md5(secret, ":OA6MG9tEQGm2hh:OA6MHXh6VqTrRk").toString("hex");
    const what = md5("AUTHENTICATE:imap/elwood.innosoft.com").toString("hex");
    return md5(`${session}:OA6MG9tEQGm2hh:00000001:OA6MHXh6VqTrRk:auth:${what}`).toString("hex");
  };
  const response = (user: string, password: string) =>
    /response=([0-9a-f]{32})/.exec(answer(RFC, { user, password }).token.toString())?.[1];

  test("are hashed in ISO 8859-1 where that writes them, and in UTF-8 otherwise", () => {
    expect(response("\u00fc", "p\u00fc")).toBe(expected(Buffer.from([0xfc]), Buffer.from([0x70, 0xfc])));
    expect(response("u", "\u0436-\u00fc")).toBe(expected(Buffer.from("u"), Buffer.from("\u0436-\u00fc", "utf8")));
  });

  test("are sent in UTF-8, with a quote and a backslash escaped there and not in the hash", () => {
    const { token } = answer(RFC, { user: 'a"b\\\u00fc', password: 'c"\\' });
    expect(token.toString("utf8")).toContain('username="a\\"b\\\\\u00fc"');
    expect(token.toString()).not.toContain('c"');
    expect(response('a"b\\', 'c"\\')).toBe(expected(Buffer.from('a"b\\'), Buffer.from('c"\\')));
  });
});

describe("a challenge", () => {
  test.each([
    ["a second nonce", `${RFC},nonce="b"`],
    ["a second realm", `${RFC},realm="b"`],
    ["no nonce", 'realm="a",algorithm=md5-sess'],
    ["an empty nonce", 'realm="a",nonce="",algorithm=md5-sess'],
    ["another algorithm", 'realm="a",nonce="b",algorithm=md5'],
    ["no algorithm", 'realm="a",nonce="b"'],
    ["an open quote", 'realm="a",algorithm=md5-sess,nonce="b'],
    ["words", "please sign in"],
    ["nothing", ""],
    ["more than 4 KiB", `${RFC}${","}x="${"y".repeat(4_096)}"`],
  ])("with %s is refused", (_, challenge) => {
    expect(() => answer(challenge)).toThrow(ZookeeperError);
    expect(() => answer(challenge)).toThrow("The server's challenge is not one of DIGEST-MD5");
  });

  test("is read with blanks and empty parts, as the RFC lets it be written", () => {
    expect(answer(RFC.replaceAll(",", " , ,")).token.equals(answer(RFC).token)).toBe(true);
  });

  test("of one character 4 KiB long is read at once", () => {
    for (const character of ['"', ",", " ", "\\", "a", "="]) {
      const started = performance.now();
      expect(() => answer(`a="${character.repeat(4_000)}`)).toThrow(ZookeeperError);
      expect(performance.now() - started).toBeLessThan(200);
    }
  });
});
