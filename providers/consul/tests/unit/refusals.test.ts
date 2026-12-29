/** What each refusal of the server becomes, in the words the live servers answered with. */
import { describe, expect, test } from "bun:test";
import { asSentence, ConsulError, notConsul, refusedBeforeSend, toThrown } from "../../src/errors";
import { refusalOf } from "../../src/refusals";
import type { ConsulRequest } from "../../src/requests";
import { secretForms } from "../../src/server-text";
import { shownName } from "../../src/shown";
import { TOKEN } from "../helpers/credentials";

const READ: ConsulRequest = { name: "read", keys: ["app/b"] };
const NAMES: ConsulRequest = { name: "names", prefix: "app/" };
const PUT: ConsulRequest = { name: "put", key: "app/a", value: Buffer.from("a value"), flags: "0" };
const CAS: ConsulRequest = { ...PUT, index: "7" };
const DELETE: ConsulRequest = { name: "delete", key: "app/a", index: "7" };
const TREE: ConsulRequest = { name: "deleteTree", prefix: "app/" };
const NODES: ConsulRequest = { name: "nodes" };
const MAY = "The write may have been carried out. Read the keys before you send it again.";

const failed = (what: string) => ({ Results: null, Errors: [{ OpIndex: 1, What: what }] });
const denied = (right: string) =>
  `Permission denied: token with AccessorID '00000000-0000-0000-0000-00000000000a' lacks permission '${right}'`;

function refusal(status: number, said: string | object, request: ConsulRequest) {
  const text = typeof said === "string" ? said : JSON.stringify(said);
  const body = typeof said === "string" ? undefined : said;
  return refusalOf({ status, text, body }, request, { datacenter: "dc9", secretForms: secretForms([TOKEN]) });
}

const ROWS: readonly (readonly [number, string | object, ConsulRequest, string, string])[] = [
  [403, "ACL not found", NAMES, "authentication", "The server does not know this ACL token, or it has expired."],
  [403, `${denied("node:read")} on "n1"`, NODES, "permission", "This token may not list nodes."],
  [409, failed(`${denied("key:write")} on "app/a"`), PUT, "permission", "This token may not write this key."],
  [
    409,
    failed(`${denied("key:write")} on "app/"`),
    TREE,
    "permission",
    "This token may not delete the keys under this prefix. Every key under the prefix needs the right to write. Nothing was deleted.",
  ],
  [
    403,
    "Access is restricted",
    READ,
    "permission",
    "This agent takes PUT requests only from the addresses in its allow_write_http_from. Values are read with PUT, so Studio can list keys here and cannot read them.",
  ],
  [
    403,
    "Endpoint is blocked by agent configuration",
    NODES,
    "permission",
    "This agent's block_endpoints closes the route that would list nodes.",
  ],
  [
    403,
    `${denied("key:list")} on "app/"`,
    NAMES,
    "permission",
    "This token may not list keys under app/. This agent asks for the policy list (enable_key_list_policy).",
  ],
  [
    403,
    denied("key:list"),
    { name: "names", prefix: "" },
    "permission",
    "This token may not list all keys. This agent asks for the policy list (enable_key_list_policy).",
  ],
  [403, "a proxy says no", NODES, "permission", "The server refused to list nodes: a proxy says no."],
  [403, "", NODES, "permission", "The server refused to list nodes."],
  [
    409,
    failed('failed to set key "app/a", index is stale'),
    CAS,
    "query",
    "The key app/a was changed since index 7, or it does not exist. Read it again. Nothing was changed.",
  ],
  [
    409,
    failed('failed to delete key "app/a", index is stale'),
    DELETE,
    "query",
    "The key app/a was changed since index 7, or it does not exist. Read it again. Nothing was changed.",
  ],
  [
    409,
    failed('failed to set key "app/a", index is stale'),
    { ...PUT, index: "0" },
    "query",
    "The key app/a exists already. Nothing was changed.",
  ],
  [
    400,
    "Invalid key in transaction: empty key name is not allowed",
    PUT,
    "query",
    "The server does not take this write: Invalid key in transaction: empty key name is not allowed.",
  ],
  [
    500,
    'invalid key name, keys should respect the "^[a-zA-Z0-9,_./\\-?&=]+$" format',
    NAMES,
    "query",
    "This version of Consul lists only prefixes of letters, digits and , _ . / - ? & =. Name a shorter prefix, or read the key with kv get.",
  ],
  [
    413,
    "Request body(700000 bytes) too large, max size: 524288 bytes.",
    PUT,
    "query",
    "The value is larger than the server takes. Its limits are txn_max_req_len and kv_max_value_size, 512 KiB by default, which is about 393,000 bytes of data in one command. Nothing was changed.",
  ],
  [
    429,
    "rate limit exceeded",
    NODES,
    "database",
    "The server takes no more requests at this moment (request_limits). Run it again later.",
  ],
  [500, "No path to datacenter", PUT, "connection", "This agent knows no datacenter dc9."],
  [
    500,
    "rpc error making call: stream closed",
    NODES,
    "connection",
    "The agent could not reach a server of the datacenter: rpc error making call: stream closed.",
  ],
  [
    500,
    "rpc error making call: stream closed",
    PUT,
    "connection",
    `The agent could not reach a server of the datacenter: rpc error making call: stream closed. ${MAY}`,
  ],
  [500, "No cluster leader", NAMES, "database", "The datacenter has no leader now. Reads work with -stale."],
  [503, "", PUT, "database", `The datacenter has no leader now. Reads work with -stale. ${MAY}`],
  [
    404,
    "Invalid URL path: not a recognized HTTP API endpoint",
    NODES,
    "connection",
    "The server does not know this request. It may be older than 1.21, or not Consul.",
  ],
  [
    405,
    "method PUT not allowed",
    READ,
    "connection",
    "The server does not know this request. It may be older than 1.21, or not Consul.",
  ],
  [
    400,
    "Client sent an HTTP request to an HTTPS server.\n",
    NODES,
    "connection",
    "The agent speaks TLS on this port. Choose an SSL mode.",
  ],
  [500, "something broke", NODES, "database", "something broke."],
  [500, "something broke", TREE, "database", `something broke. ${MAY}`],
  [502, "", NODES, "database", "The server failed without a word."],
  [302, "", PUT, "connection", `The server answered HTTP 302 without a word of Consul. Check Host and Port. ${MAY}`],
  [418, "", PUT, "connection", `The server answered HTTP 418 without a word of Consul. Check Host and Port. ${MAY}`],
  [418, "", NODES, "connection", "The server answered HTTP 418 without a word of Consul. Check Host and Port."],
  [
    500,
    'rpc error making call: EOF for "ACL not found"',
    PUT,
    "connection",
    `The agent could not reach a server of the datacenter: rpc error making call: EOF for "ACL not found". ${MAY}`,
  ],
  [
    400,
    "",
    { name: "healthService", service: "\u202egnp" },
    "query",
    "The name \\u202egnp holds a character that Consul takes in no address, such as a no-break space or a mark of direction.",
  ],
  [
    400,
    "",
    { name: "nodeServices", node: "a\u00a0b" },
    "query",
    "The name a\u00a0b holds a character that Consul takes in no address, such as a no-break space or a mark of direction.",
  ],
  [
    400,
    "",
    { name: "names", prefix: "a\u3000" },
    "query",
    "The name a\u3000 holds a character that Consul takes in no address, such as a no-break space or a mark of direction.",
  ],
  [
    400,
    "",
    { name: "healthService", service: "na\u00efve \u4e16+" },
    "connection",
    "The server answered HTTP 400 without a word of Consul. Check Host and Port.",
  ],
];

describe("a refusal", () => {
  test.each(ROWS)("HTTP %d %p", (status, said, request, kind, sentence) => {
    const { kind: found, message, fate } = refusal(status, said, request);
    expect([found, message]).toEqual([kind as ConsulError["kind"], sentence]);
    expect(fate).toBe(sentence.endsWith(MAY) ? "unknown" : undefined);
    expect(message).not.toContain("a value");
  });

  test.each([
    [400, "<html>Bad Request</html>"],
    [400, { message: "no" }],
    [403, "<html>Forbidden</html>"],
    [403, "<html>Permission denied</html>"],
    [500, "<html>No path to datacenter</html>"],
    [403, { message: "Forbidden" }],
    [404, "<html>Not Found</html>"],
    [405, "<html>405 Not Allowed</html>"],
    [408, "<html>Request Time-out</html>"],
    [409, "<html>index is stale</html>"],
    [409, { message: "Conflict" }],
    [429, "slow down"],
    [499, ""],
  ])("HTTP %d %j, which is not Consul's, leaves a write open and not a read", (status, said) => {
    for (const request of [PUT, DELETE, TREE]) {
      const { message, fate } = refusal(status, said, request);
      expect([message.endsWith(` ${MAY}`), fate]).toEqual([true, "unknown"]);
      expect(message).not.toMatch(/token|Nothing was/);
    }
    expect(refusal(status, said, NODES).message).not.toContain(MAY);
  });

  test("of Consul's own words says that nothing was written", () => {
    for (const [status, said] of [
      [429, "rate limit exceeded, try again later or against a different server"],
      [405, "method PUT not allowed"],
      [404, "Invalid URL path: not a recognized HTTP API endpoint"],
      [403, "Endpoint is blocked by agent configuration"],
      [400, "Failed to parse body: unexpected EOF"],
    ] as const) {
      expect(refusal(status, said, PUT)).toMatchObject({ fate: undefined });
    }
  });

  test("shows no token, no second line and no more than 2,000 characters of the server's", () => {
    expect(refusal(500, `failed for ${TOKEN}`, NODES).message).toContain("withheld");
    expect(refusal(500, "a\nb\u202e", NODES).message).toBe("a\\u000ab\\u202e.");
    expect(refusal(500, "x".repeat(5_000), NODES).message).toHaveLength(2_001);
  });
});

test("a long name is cut in a sentence, at a whole character", () => {
  expect(shownName("a/b")).toBe("a/b");
  expect(shownName("\u{1f600}".repeat(200))).toBe("\u{1f600}".repeat(200));
  expect(shownName(`a${"\u{1f600}".repeat(4_000)}`)).toBe(`a${"\u{1f600}".repeat(199)}...`);
  expect(shownName("a\u202eb")).toBe("a\\u202eb");
});

test("a failure is thrown as the SDK's error of its kind, and another error as itself", () => {
  const own = refusedBeforeSend("Write one command.");
  expect(toThrown(own)).toMatchObject({ message: "Write one command. Nothing was sent.", cause: own });
  const other = new Error("a defect");
  expect(toThrown(other)).toBe(other);
  expect(notConsul(true).fate).toBe("unknown");
  expect([asSentence("a"), asSentence("a?")]).toEqual(["a.", "a?"]);
});
