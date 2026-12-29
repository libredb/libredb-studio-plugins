/** The open's two questions, and what each answer that is none of Chroma's becomes. */
import { describe, expect, test } from "bun:test";
import { isTestedVersion, openServer } from "../../src/opening";
import { NOT_ALLOWED, refused, scripted } from "../helpers/scripted";

const VERSION = { version: '"1.0.0"' };
const opened = (replies: Parameters<typeof scripted>[0], database?: string) => {
  const server = scripted({ ...VERSION, databases: [], ...replies });
  return { answer: openServer(server.send, { database, secretForms: ["hidden-key"] }), server };
};

test("the version every release from 1.0.0 on states is shown as 1.x, and another as it is, cut", async () => {
  expect(await opened({}).answer).toBe("1.x");
  expect(await opened({ version: '"0.6.3"' }).answer).toBe("0.6.3");
  expect(await opened({ version: JSON.stringify("9".repeat(100)) }).answer).toHaveLength(64);
  expect(await opened({ version: '"a hidden-key"' }).answer).not.toContain("hidden-key");
  expect([isTestedVersion("1.x"), isTestedVersion("0.6.3")]).toEqual([true, false]);
});

describe("a server that is another", () => {
  test.each(["{}", '""', "1", "null"])("answers its version as %s", async (version) => {
    await expect(opened({ version }).answer).rejects.toThrow("The answer is not one of Chroma. Check Host and Port.");
  });

  test.each([404, 410])("has no version 2 of the API, and answers %d", async (status) => {
    const version = refused(status, "Gone", "The v1 API is gone", { route: "version" });
    await expect(opened({ version }).answer).rejects.toMatchObject({
      kind: "connection",
      message: "The server has no version 2 of Chroma's API at this address. Check Host and Port.",
    });
  });
});

describe("the sign-in", () => {
  test("is held to a route a gateway guards: the databases, or the connection's one", async () => {
    const all = opened({});
    await all.answer;
    expect(all.server.routes()).toEqual(["version", "databases"]);
    const one = opened({ database: {} }, "a");
    await one.answer;
    expect(one.server.requests[1]).toEqual({ route: "database", database: "a" });
  });

  test("a refused one fails the open, and one that may not list is told what to fill in", async () => {
    const refusedKey = refused(401, "AuthError", "x");
    await expect(opened({ databases: refusedKey }).answer).rejects.toMatchObject({ kind: "authentication" });
    await expect(opened({ databases: NOT_ALLOWED() }).answer).rejects.toMatchObject({
      kind: "permission",
      message: expect.stringMatching(/Fill in Database to work in one of them\.$/),
    });
    await expect(opened({ database: NOT_ALLOWED() }, "a").answer).rejects.toMatchObject({ kind: "permission" });
  });

  test("a database that is not there does not fail it, and a path that is not there does", async () => {
    const gone = refused(404, "NotFoundError", "Database [a] not found.");
    expect(await opened({ database: gone }, "a").answer).toBe("1.x");
    await expect(opened({ database: refused(404, "", "") }, "a").answer).rejects.toMatchObject({ kind: "connection" });
  });
});
