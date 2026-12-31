/** What the root of the API must say before a connection is one. */
import { describe, expect, test } from "bun:test";
import { IrisError } from "../../src/errors";
import { factsOf } from "../../src/opening";
import { root } from "../helpers/fake-server";

const text = (content: Readonly<Record<string, unknown>> = {}): string => JSON.stringify(root(content).body);

function refusal(answer: string, namespace = "USER"): readonly [kind: string, message: string] {
  try {
    factsOf(answer, namespace);
  } catch (error) {
    if (error instanceof IrisError) return [error.kind, error.message];
    throw error;
  }
  throw new Error("not refused");
}

test("the release is read from the server's words", () => {
  expect(factsOf(text(), "USER")).toEqual({ version: "2026.3" });
  expect(factsOf(text({ version: "IRIS for Windows 2023.1.4 (Build 5U)" }), "%SYS")).toEqual({ version: "2023.1" });
  expect(factsOf(text({ version: "something else" }), "USER")).toEqual({ version: "of an unknown version" });
});

describe("what is no server of this API", () => {
  test.each([
    "",
    "<html></html>",
    "[]",
    "{}",
    '{"result":{}}',
    text({ api: "8" }),
    text({ api: 6.5 }),
    text({ version: 1 }),
    text({ namespaces: null }),
  ])("%j", (answer) => {
    expect(refusal(answer)).toEqual(["connection", expect.stringContaining("not one of the source code API")]);
  });
});

test("a server that is too old is named by the version of its API", () => {
  for (const api of [1, 4, 5])
    expect(refusal(text({ api }))).toEqual(["config", expect.stringContaining(`version ${api} of the API`)]);
  expect(factsOf(text({ api: 6 }), "USER").version).toBe("2026.3");
  expect(refusal(text({ version: "Cache for UNIX 2018.1", api: 3 }))[1]).toContain("Caché is not supported");
});

test("the namespace is one of those the account may use, and the others are not repeated", () => {
  expect(refusal(text({ namespaces: [] }))).toEqual(["permission", expect.stringContaining("no right on a database")]);
  const [kind, message] = refusal(text({ namespaces: ["SECRETS"] }));
  expect(kind).toBe("config");
  expect(message).toContain("cannot use this namespace");
  expect(message).not.toContain("SECRETS");
});
