/** A reply's code in words: each sentence, its kind, and that nothing of a request but its path stands in one. */
import { describe, expect, test } from "bun:test";
import type { SignIn } from "../../src/connection-options";
import { openRefusal, requestRefusal } from "../../src/refusals";
import type { NodeRequest } from "../../src/requests";

const access = [{ permissions: 31, scheme: "digest", id: "u:a-hash-of-a-test" }];
const digest: SignIn = { mechanism: "digest", user: "u", password: "a-password" };
const data = Buffer.from("a-value-of-a-test");
const REQUESTS = {
  exists: { name: "exists", path: "/p/a" },
  getData: { name: "getData", path: "/p/a" },
  getChildren: { name: "getChildren", path: "/p/a" },
  count: { name: "count", path: "/p/a" },
  getAcl: { name: "getAcl", path: "/p/a" },
  whoami: { name: "whoami" },
  create: { name: "create", path: "/p/a", data, access, sequential: false },
  createContainer: { name: "createContainer", path: "/p/a", data, access },
  createTtl: { name: "createTtl", path: "/p/a", data, access, sequential: false, ttlMs: 1 },
  setData: { name: "setData", path: "/p/a", data, version: 7 },
  setAcl: { name: "setAcl", path: "/p/a", access, version: 7 },
  delete: { name: "delete", path: "/p/a", version: 7 },
} satisfies Record<string, NodeRequest>;
type Name = keyof typeof REQUESTS;

const told = (code: number, name: Name, signIn: SignIn | undefined = digest) => {
  const { kind, message } = requestRefusal(code, REQUESTS[name], signIn);
  return [kind, message];
};

describe("a code of a request", () => {
  const rows: readonly (readonly [number, Name, string, string])[] = [
    [-101, "exists", "query", "The node /p/a does not exist."],
    [-101, "delete", "query", "The node /p/a does not exist."],
    [-101, "create", "query", "The parent of /p/a does not exist."],
    [-101, "createTtl", "query", "The parent of /p/a does not exist."],
    [-102, "getData", "permission", "This sign-in may not read /p/a."],
    [-102, "getAcl", "permission", "This sign-in may not read the access list of /p/a."],
    [-102, "create", "permission", "This sign-in may not create below /p."],
    [-102, "createContainer", "permission", "This sign-in may not create below /p."],
    [-102, "delete", "permission", "This sign-in may not delete below /p."],
    [-102, "setData", "permission", "This sign-in may not change /p/a."],
    [-102, "setAcl", "permission", "This sign-in may not change the access list of /p/a."],
    [-103, "setData", "query", "The node /p/a has another version than 7. Read it again. Nothing was changed."],
    [-108, "create", "query", "The parent is an ephemeral node, which takes no children."],
    [-110, "create", "query", "The node /p/a exists already."],
    [-111, "delete", "query", "The node /p/a has children. Delete them first."],
    [
      -114,
      "setAcl",
      "query",
      "The server refused the access list: an entry is wrong, or auth is used without a sign-in.",
    ],
    [-125, "create", "query", "The server has no quota left for this node."],
    [-6, "createTtl", "query", "This server offers no nodes with a time to live (extendedTypesEnabled)."],
    [-6, "count", "database", "The server answered with the error -6."],
    [-8, "setData", "query", "The server refused the arguments."],
    [-8, "delete", "query", "The server refused the arguments. The root and /zookeeper cannot be deleted."],
    [-112, "exists", "connection", "The session has expired. Run the command again."],
    [-118, "exists", "connection", "The session has expired. Run the command again."],
    [-115, "exists", "authentication", "The server refused the sign-in."],
    [-124, "exists", "authentication", "The server asks for another way to sign in."],
    [-127, "exists", "database", "The server answered with the error -127."],
    [-102, "whoami", "database", "The server answered with the error -102."],
  ];
  test.each(rows)("%d for %s", (code, name, kind, message) => {
    expect(told(code, name)).toEqual([kind, message]);
  });

  test("no sentence repeats a value, a password or a hash", () => {
    for (const name of Object.keys(REQUESTS) as Name[]) {
      for (let code = -130; code < 0; code += 1) {
        expect(told(code, name).join(" ")).not.toMatch(/a-value-of-a-test|a-password|a-hash-of-a-test/);
      }
    }
  });

  test("a path stands in one line, and not longer than a sentence can hold", () => {
    const path = `/a\u202e${"x".repeat(5_000)}`;
    const { message } = requestRefusal(-101, { name: "exists", path }, undefined);
    expect(message).toStartWith("The node /a\\u202exxx");
    expect(message).toEndWith("... does not exist.");
    expect(message.length).toBeLessThan(400);
  });
});

test("a code of the open", () => {
  expect(openRefusal(-115, { ...digest, mechanism: "sasl" }).message).toContain("zookeeper.fips-mode");
  expect(openRefusal(-124, undefined).message).toBe(
    "The server asks for another way to sign in. Fill in User and Password.",
  );
  expect(openRefusal(-119, undefined).message).toContain("serves only read-only clients");
  expect(openRefusal(-4, undefined)).toMatchObject({ kind: "database" });
});

test("a long path is shown by its start, in every sentence that names one", () => {
  const path = `/${"p".repeat(2_000)}`;
  const shown = `${path.slice(0, 256)}...`;
  const inWords = (code: number, name: "getData" | "create") =>
    requestRefusal(code, { ...REQUESTS[name], path } as NodeRequest, digest).message;
  expect(inWords(-102, "getData")).toBe(`This sign-in may not read ${shown}.`);
  expect(inWords(-101, "getData")).toBe(`The node ${shown} does not exist.`);
  expect(inWords(-101, "create")).toBe(`The parent of ${shown} does not exist.`);
});
