/** Each code of a server in words, and that no text of a server brings the password or a hidden sign with it. */
import { describe, expect, test } from "bun:test";
import type { Result } from "../../src/messages";
import { disconnected, searchRefusal, signInRefusal, startTlsRefusal } from "../../src/refusals";
import { optionsOf, PASSWORD, SIGN_IN } from "../helpers/line";

const SIMPLE = optionsOf(389, { connection: SIGN_IN });
const ANONYMOUS = optionsOf(389);
const CERTIFICATE = optionsOf(389, {
  connection: { signIn: "certificate" },
  tls: { mode: "require", clientCert: "C", clientKey: "K" },
});
const result = (code: number, more: Partial<Result> = {}): Result => ({
  code,
  matched: "",
  text: "",
  referrals: [],
  ...more,
});
const told = ({ kind, message }: { kind: string; message: string }) => [kind, message];
const WANTS_TLS = "The server takes this sign-in only over TLS. Choose an SSL mode under SSL / TLS.";

describe("a sign-in", () => {
  test.each([
    [49, "authentication", "The server refused User or Password."],
    [7, "authentication", "The server takes no sign-in with a password."],
    [8, "authentication", WANTS_TLS],
    [13, "authentication", WANTS_TLS],
    [34, "authentication", "User is no DN the server reads."],
    [48, "authentication", "The server wants a sign-in for this."],
    [51, "connection", "The server is busy, or shuts down."],
    [52, "connection", "The server is busy, or shuts down."],
    [53, "authentication", "The server refuses this sign-in."],
    [80, "authentication", "The server refused the sign-in with code 80."],
  ])("with code %i", (code, kind, sentence) => {
    expect(told(signInRefusal(result(code), SIMPLE))).toEqual([kind, sentence]);
  });

  test.each([
    [7, "The server takes no sign-in by client certificate."],
    [14, "The server takes no sign-in by client certificate."],
    [49, "The server refused the client certificate."],
  ])("by certificate with code %i", (code, sentence) => {
    expect(told(signInRefusal(result(code), CERTIFICATE))).toEqual(["authentication", sentence]);
  });

  test.each([
    ["525", "User or Password is wrong."],
    ["52e", "User or Password is wrong."],
    ["530", "This account may not sign in at this time."],
    ["531", "This account may not sign in from here."],
    ["532", "The password of this account has expired."],
    ["533", "This account is disabled."],
    ["701", "This account has expired."],
    ["773", "The password of this account has to be changed first."],
    ["775", "This account is locked."],
    ["999", "The server refused User or Password."],
  ])("at a domain controller that states %s", (data, sentence) => {
    const text = `80090308: LdapErr: DSID-0C0903A9, comment: AcceptSecurityContext error, data ${data}, v1db1`;
    const { message } = signInRefusal(result(49, { text }), SIMPLE);
    expect(message).toBe(`${sentence} The server says: ${text}`);
  });
});

describe("a search", () => {
  const BASE = "ou=people,dc=example,dc=test";
  const SCHEMA = "The filter asks for something the schema does not allow.";

  test.each([
    [2, "query", "The server takes the request for a protocol error."],
    [12, "query", "The server does not take a part of this search."],
    [16, "query", SCHEMA],
    [17, "query", SCHEMA],
    [18, "query", SCHEMA],
    [21, "query", SCHEMA],
    [32, "query", `There is no entry ${BASE}, or this sign-in may not see it.`],
    [34, "query", "The server does not read this DN."],
    [50, "query", "This sign-in may not read here."],
    [8, "authentication", WANTS_TLS],
    [51, "connection", "The server is busy, or shuts down."],
    [53, "query", "The server refuses this search."],
    [1, "query", "The server failed with code 1."],
    [80, "query", "The server failed with code 80."],
  ])("with code %i", (code, kind, sentence) => {
    expect(told(searchRefusal(result(code), BASE, SIMPLE))).toEqual([kind, sentence]);
  });

  test("names the nearest entry above one that is not there", () => {
    const { message } = searchRefusal(result(32, { matched: "dc=example,dc=test" }), BASE, SIMPLE);
    expect(message).toEndWith("may not see it. The nearest entry above it is dc=example,dc=test.");
    expect(searchRefusal(result(32), "", SIMPLE).message).toStartWith("There is no entry of the server's own,");
  });

  test("that wants a sign-in says so, by its code or by its text", () => {
    const sentence = "The server wants a sign-in for this.";
    expect(searchRefusal(result(50), BASE, ANONYMOUS).message).toBe(sentence);
    for (const text of [
      "Operation unavailable without authentication",
      "In order to perform this operation a successful bind must be completed on the connection.",
    ]) {
      expect(searchRefusal(result(1, { text }), BASE, ANONYMOUS).message).toBe(`${sentence} The server says: ${text}`);
    }
  });
});

describe("the text of a server", () => {
  // Security: a text that repeats the password is shown without it, in each form it may have there.
  test("is shown without the password", () => {
    for (const said of [PASSWORD, encodeURIComponent(PASSWORD), Buffer.from(PASSWORD).toString("base64")]) {
      for (const error of [
        signInRefusal(result(49, { text: `bad ${said} here` }), SIMPLE),
        searchRefusal(result(80, { text: `bad ${said} here`, matched: said }), "dc=x", SIMPLE),
        searchRefusal(result(32, { matched: `cn=${said}` }), "dc=x", SIMPLE),
        startTlsRefusal(result(52, { text: said }), SIMPLE),
        disconnected(result(52, { text: said }), SIMPLE),
      ]) {
        expect(error.message).not.toContain(said);
      }
    }
  });

  test("is one line, without a NUL at its end and without a sign that reorders it", () => {
    const { message } = searchRefusal(result(80, { text: "a\u202eb\nc\0\0" }), "dc=x", SIMPLE);
    expect(message).toBe("The server failed with code 80. The server says: a\\u202eb\\u000ac");
    expect(searchRefusal(result(80, { text: "  \0" }), "dc=x", SIMPLE).message).toBe("The server failed with code 80.");
  });

  test("ends at 2,000 characters", () => {
    const { message } = searchRefusal(result(80, { text: "word ".repeat(1_000) }), "dc=x", SIMPLE);
    expect(message.length).toBe("The server failed with code 80. The server says: ".length + 2_003);
  });
});
