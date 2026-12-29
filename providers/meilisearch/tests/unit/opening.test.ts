/** The open's questions: how the server is told from another, and how each kind of key signs in. */
import { describe, expect, test } from "bun:test";
import { openServer } from "../../src/opening";
import { capturedRefusal, VERSIONS } from "../helpers/captures";
import { NO_INDEX, NOT_ALLOWED, refused, scripted } from "../helpers/scripted";

const TRIED = { route: "search", index: "studio-sign-in-check" } as const;
const opened = (replies: Parameters<typeof scripted>[0]) => {
  const server = scripted(replies);
  return { answer: openServer(server.send, (text) => text.replace("hidden", "...")), server };
};

test("a key that may read the version is asked for nothing more", async () => {
  const { answer, server } = opened({ version: { pkgVersion: "1.60.2" } });
  expect(await answer).toBe("1.60.2");
  expect(server.routes()).toEqual(["version"]);
  expect(await opened({ version: { pkgVersion: `hidden${"9".repeat(100)}` } }).answer).toBe(`...${"9".repeat(61)}`);
});

test.each([{}, null, { pkgVersion: 5 }, { pkgVersion: "" }])(
  "a server that states no version is another: %j",
  async (version) => {
    await expect(opened({ version }).answer).rejects.toThrow("not one of Meilisearch");
  },
);

describe("a key that may not read the version", () => {
  const version = NOT_ALLOWED({ route: "version" });

  test("signs in by the list of indexes", async () => {
    const { answer, server } = opened({ version, indexes: { results: [] } });
    expect(await answer).toBeUndefined();
    expect(server.requests[1]).toEqual({ route: "indexes", params: { limit: "1" } });
  });

  test("or by a search in an index that need not be there, which none is made by", async () => {
    for (const search of [{ hits: [] }, NO_INDEX(TRIED)]) {
      const { answer, server } = opened({ version, indexes: NOT_ALLOWED(), search });
      // oxlint-disable-next-line no-await-in-loop -- one key after the other.
      expect(await answer).toBeUndefined();
      expect(server.requests[2]).toEqual({ ...TRIED, body: '{"q":"","limit":0}' });
    }
  });

  test.each(VERSIONS)("or by the refusal that names the index, for a key of other indexes: %s", async (captured) => {
    const { status, body } = capturedRefusal(captured, "a tenant token on another index");
    const { message, code } = JSON.parse(body) as { message: string; code: string };
    const search = refused(status, code, message.replaceAll("types", TRIED.index), TRIED);
    expect(await opened({ version, indexes: NOT_ALLOWED(), search }).answer).toBeUndefined();
  });

  test("and is refused where none of them is allowed", async () => {
    await expect(opened({ version, indexes: NOT_ALLOWED(), search: NOT_ALLOWED(TRIED) }).answer).rejects.toMatchObject({
      kind: "authentication",
      message: "The server refused the API key: it is wrong or has expired, or it may neither list indexes nor search.",
    });
  });

  test("another failure is that failure, wherever it comes", async () => {
    const broken = refused(500, "internal", "broken");
    for (const replies of [
      { version: broken },
      { version, indexes: broken },
      { version, indexes: NOT_ALLOWED(), search: broken },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one failure after the other.
      await expect(opened(replies).answer).rejects.toBe(broken);
    }
  });
});
