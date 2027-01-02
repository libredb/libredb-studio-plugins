/** What each failure Dgraph says becomes, by the texts measured on 24.1.9 and 25.5.2. */
import { describe, expect, test } from "bun:test";
import { failureIn, refusalOf } from "../../src/refusals";
import type { DgraphRequest } from "../../src/routes";
import { secretForms } from "../../src/server-text";
import { PASSWORD } from "../helpers/credentials";

const QUERY: DgraphRequest = { route: "query", text: "{ q(func: has(name)) { name } }" };
const asked = (request: DgraphRequest = QUERY, signIn: "nothing" | "token" | "user" = "nothing") => ({
  request,
  signIn,
  secretForms: secretForms([PASSWORD]),
});
const said = (message: string, ...rest: Parameters<typeof asked>) => failureIn([{ message }], asked(...rest));

describe("a sign-in", () => {
  const LOGIN: DgraphRequest = { route: "login", user: "ann", password: PASSWORD, namespace: 0 };
  test.each<[string, string]>([
    [
      "resolving login failed because invalid username or password",
      "Dgraph refused the sign-in. The user, what was entered with it or the namespace is wrong, or this server has no access control lists: leave User empty then.",
    ],
    [
      "resolving login failed because Invalid X-Dgraph-AuthToken",
      "This server asks for its security token at the sign-in of a user, and this version of the provider sends one or the other.",
    ],
  ])("%s", (message, sentence) => {
    expect(said(message, LOGIN, "user")).toMatchObject({ kind: "authentication", message: sentence });
  });

  test("with the word for a password as the password is told in a sentence without it, which Studio shows", () => {
    const sentences = [
      said("resolving login failed because invalid username or password", LOGIN, "user").message,
      refusalOf(401, "", asked(LOGIN, "user")).message,
      refusalOf(403, "", asked(QUERY, "user")).message,
    ];
    for (const sentence of sentences) expect(sentence).not.toMatch(/password/i);
  });

  test("that fails for another reason says it", () => {
    expect(said("resolving login failed because rpc error: code = Unknown desc = no leader", LOGIN)).toMatchObject({
      kind: "database",
      message: "no leader.",
    });
  });
});

describe("who asks", () => {
  const ANONYMOUS =
    'the query requires an identified caller, and this request presented no credential that verified. This cluster runs with --security "anonymous=none"';
  const EXPIRED =
    "rpc error: code = Unauthenticated desc = unable to parse jwt token: token has invalid claims: Token is expired";

  test("nobody is told what to enter", () => {
    expect(said("rpc error: code = Unauthenticated desc = no accessJwt available")).toMatchObject({
      kind: "authentication",
      message: "This server asks for a user. Enter User and Password.",
    });
    expect(said("rpc error: code = PermissionDenied desc = no accessJwt available", { route: "state" }).kind).toBe(
      "authentication",
    );
    expect(said(ANONYMOUS).message).toBe(
      "This server asks for its security token. Leave User empty and enter the token as the password.",
    );
    expect(said(ANONYMOUS, QUERY, "token").message).toBe(
      "This server did not take the token in Password as its security token.",
    );
  });

  test("a token that is over may be followed by a new one", () => {
    expect(said(EXPIRED, QUERY, "user")).toMatchObject({
      kind: "authentication",
      facts: { isTokenRefused: true },
      message:
        "Dgraph no longer accepts this sign-in. Dgraph says: unable to parse jwt token: token has invalid claims: Token is expired.",
    });
  });

  test("a user without the right is told what is not allowed", () => {
    const guardians =
      "rpc error: code = PermissionDenied desc = Only guardians are allowed access. User 'ann' is not a member of guardians group.";
    expect(said(guardians, { route: "state" }, "user")).toMatchObject({
      kind: "permission",
      message:
        "This user may not read the sizes of the predicates. Only guardians are allowed access. User 'ann' is not a member of guardians group.",
    });
  });
});

describe("a query", () => {
  test("that took too long by the server's own limit", () => {
    expect(said(": context deadline exceeded")).toMatchObject({
      kind: "timeout",
      message:
        "Dgraph ended the query at its own limit. Narrow it, or have the operator of the server raise query-timeout.",
    });
  });

  test.each([
    "Exceeded query edge limit = 1000000. Found 1000001 edges.",
    "the server is in draining mode and client requests will only be allowed after exiting the mode",
  ])("is no fault of its text: %s", (message) => {
    expect(said(message).kind).toBe("database");
  });

  const inText = (text: string, message: string) => {
    const error = said(message, { route: "query", text });
    const { position } = error.facts;
    return [error.kind, error.message, position === undefined ? undefined : text.slice(position - 1)];
  };

  test.each<[string, string, string, string]>([
    [
      "{ q(func: foo(name)) { name } }",
      "line 1 column 8: Function name: foo is not valid.",
      "Line 1, column 9: Function name: foo is not valid.",
      ": foo(name)) { name } }",
    ],
    [
      "\n\n  { q(func: foo(name)) { name } }",
      "line 1 column 8: Function name: foo is not valid.",
      "Line 3, column 11: Function name: foo is not valid.",
      ": foo(name)) { name } }",
    ],
    [
      "{\r\n  q(func: foo(name)) { name }\r\n}",
      "line 3 column 8: Function name: foo is not valid.",
      "Line 2, column 9: Function name: foo is not valid.",
      ": foo(name)) { name }\r\n}",
    ],
    [
      '{ q(func: eq(name, "éé😀")) { name ) }',
      "while lexing { q(func: eq(name, \"éé😀\")) { name ) } at line 1 column 39: Unrecognized character in lexText: U+0029 ')'",
      "Line 1, column 36: Unrecognized character in lexText: U+0029 ')'.",
      ") }",
    ],
    ["{\n\n", "while lexing { at line 1 column 1: Invalid DQL", "Line 1, column 2: Invalid DQL.", "\n\n"],
    [
      "{ q(func: has(name)) { name }",
      "while lexing { q(func: has(name)) { name } at line 1 column 29: Unclosed action",
      "Line 1, column 30: Unclosed action.",
      "",
    ],
  ])("%j has its fault where %s", (text, message, sentence, rest) => {
    expect(inText(text, message)).toEqual(["query", sentence, rest]);
  });

  test.each<[string, string]>([
    ["line 0 column 1: x", "x."],
    ["line 900 column 1: x", "x."],
    [": Predicate age is not indexed", "Predicate age is not indexed."],
    [
      "Some variables are defined but not used\nDefined:[a]\nUsed:[]\n",
      "Some variables are defined but not used Defined:[a] Used:[].",
    ],
  ])("%j has no place", (message, sentence) => {
    expect(inText("{ q }", message)).toEqual(["query", sentence, undefined]);
  });
});

describe("words of a refusal that stand in the user's own text", () => {
  const WORDS = [
    "invalid username or password",
    "Invalid X-Dgraph-AuthToken",
    "no accessJwt available",
    "requires an identified caller",
    "rpc error: code = Unauthenticated desc = x",
    "rpc error: code = PermissionDenied desc = x",
    "Only guardians",
    "context deadline exceeded",
    "Exceeded query edge limit",
    "too many results",
    "429 Too Many Requests",
    "draining mode",
  ];

  test.each(WORDS)("are no refusal where Dgraph repeats them: %s", (words) => {
    for (const [text, message] of [
      [
        `# ${words}\n{ q(func: has(name)) { name ) }`,
        `while lexing # ${words}\n{ q(func: has(name)) { name ) } at line 2 column 28: Unrecognized character`,
      ],
      [
        `{ q(func: eq(name, "${words}")) { name `,
        `while lexing { q(func: eq(name, "${words}")) { name at line 1 column 9: Unclosed action`,
      ],
      [`${words} {`, `while lexing ${words} { at line 1 column 0: Invalid operation type: ${words}`],
      [
        `{ q(func: eq(age, "${words}")) { name } }`,
        `: Got error: strconv.ParseInt: parsing "${words}": invalid syntax while running: name:"eq" args:"${words}"`,
      ],
      [
        `query q($a: int = "${words}") { q(func: eq(age, $a)) { name } }`,
        `Expected an int but got ${words}: strconv.ParseInt: parsing "${words}": invalid syntax`,
      ],
      [
        `{ q(func: regexp(name, /${words}(/)) { name } }`,
        `: error parsing regexp: missing closing ): \`(?m)${words}(\``,
      ],
      [
        `{ q(func: uid("${words}")) { name } }`,
        `Some variables are used but not defined\nDefined:[]\nUsed:[${words}]\n`,
      ],
    ] as const) {
      const { kind, facts } = said(message, { route: "query", text }, "user");
      expect([message, kind, facts.isTokenRefused]).toEqual([message, "query", undefined]);
    }
  });

  test.each<[string, string]>([
    ["rpc error: code = PermissionDenied desc = no accessJwt available", "authentication"],
    ["rpc error: code = Unauthenticated desc = query requires an identified caller, and this", "authentication"],
    ["the query requires an identified caller, and this request presented none", "authentication"],
    ["rpc error: code = Unauthenticated desc = unable to parse jwt token: Token is expired", "authentication"],
    ["rpc error: code = PermissionDenied desc = unauthorized to query", "permission"],
    ["rpc error: code = PermissionDenied desc = Only guardians are allowed access.", "permission"],
    [": context deadline exceeded", "timeout"],
    [": Exceeded query edge limit = 1000000. Found 1000001 edges.", "database"],
    ["while running ToJson: Couldn't evaluate @normalize directive - too many results", "database"],
    ["the server is in draining mode and client requests", "database"],
  ])("leave a refusal what it is: %s", (message, kind) => {
    const text = `{ q(func: anyofterms(name, "${WORDS.join(" ")}")) { name } }`;
    expect(said(message, { route: "query", text }, "user").kind).toBe(kind as never);
  });
});

describe("the words of the server", () => {
  test("hold no credential and no more than a sentence takes", () => {
    expect(said(`wrong ${PASSWORD}`).message).not.toContain("fixture");
    expect(said("x".repeat(5_000)).message).toHaveLength(1_003);
    expect(said("a\u202eb\u0000").message).not.toMatch(/[\u202e\u0000]/);
  });

  test("may be missing", () => {
    expect(said(" ").message).toBe("Dgraph failed without a word.");
    for (const errors of [[], [{}], "x", null, [{ message: 5 }]]) {
      expect(failureIn(errors, asked()).message).toStartWith("The answer is not one of Dgraph.");
    }
  });
});

describe("another status than that of a success", () => {
  test.each<[number, string, string, string]>([
    [
      400,
      "Client sent an HTTP request to an HTTPS server.\n",
      "connection",
      "This port speaks TLS. Choose an SSL mode under SSL / TLS.",
    ],
    [404, "404 page not found\n", "connection", "The answer is not one of Dgraph. Check Host, Port and Path prefix."],
    [503, "the server is in draining mode", "database", "the server is in draining mode."],
    [
      503,
      "<html>",
      "connection",
      "The server answered HTTP 503, and not as Dgraph does. Check Host, Port and Path prefix.",
    ],
    [500, "", "connection", "The server answered HTTP 500, and not as Dgraph does. Check Host, Port and Path prefix."],
    [
      401,
      "x",
      "authentication",
      "The server or the proxy in front of it refused the sign-in with HTTP 401. Check how this connection signs in.",
    ],
  ])("%d %j", (status, body, kind, message) => {
    expect(refusalOf(status, body, asked())).toMatchObject({ kind, message });
  });
});
