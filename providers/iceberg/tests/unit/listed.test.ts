/** A list that is followed page by page, whatever the catalog answers on one. */
import { describe, expect, test } from "bun:test";
import { identifiersIn } from "../../src/answers";
import type { Send } from "../../src/client";
import { listed } from "../../src/listed";

interface Page {
  readonly names: readonly string[];
  readonly next?: string | null;
}

/** The list of a catalog that answers `page` by the number and the token of a request. */
async function read(page: (at: number, token: string) => Page) {
  const tokens: string[] = [];
  const send: Send = async (request) => {
    const token = "pageToken" in request ? request.pageToken : "";
    const { names, next } = page(tokens.push(token) - 1, token);
    const body = { identifiers: names.map((name) => ({ name })), "next-page-token": next };
    return { body, bytes: 1, parts: 1 };
  };
  const answer = await listed(send, (of) => ({ name: "tables", namespace: ["a"], ...of }), identifiersIn).then(
    ({ names, whole }) => ({ names: names.map(([name]) => name), whole }),
    ({ message }: Error) => message,
  );
  return { answer, tokens };
}

const AGAIN = "The catalog answered one page twice, or 100 pages without a name, so its list was given up.";

describe("a list", () => {
  test("goes on from each token until there is none, and has each name once in order", async () => {
    const pages: Page[] = [
      { names: ["b", "a"], next: "x+/=" },
      { names: [], next: "y" },
      { names: ["c", "a"], next: "" },
    ];
    expect(await read((at) => pages[at] as Page)).toEqual({
      answer: { names: ["a", "b", "c"], whole: true },
      tokens: ["", "x+/=", "y"],
    });
  });

  test("is given up where one page comes again, or where no name comes", async () => {
    const ring = await read((at) => ({ names: [String(at)], next: at % 2 === 0 ? "a" : "b" }));
    expect(ring).toEqual({ answer: AGAIN, tokens: ["", "a", "b"] });
    const empty = await read((at) => ({ names: ["same"], next: String(at) }));
    expect(empty.answer).toBe(AGAIN);
    expect(empty.tokens).toHaveLength(101);
  });

  test("ends at 10,000 names, and says whether it ended there", async () => {
    const names = (count: number) => Array.from({ length: count }, (_, at) => String(at));
    const most = await read(() => ({ names: names(10_000) }));
    expect(most.answer).toMatchObject({ whole: true });
    const more = await read(() => ({ names: names(10_001), next: "a" }));
    expect(more.answer).toMatchObject({ whole: false });
    expect((more.answer as { names: string[] }).names).toHaveLength(10_000);
    expect(more.tokens).toHaveLength(1);
  });

  test("takes no token that an address cannot hold", async () => {
    for (const next of ["x".repeat(8_193), "\u001f".repeat(3_000), "\ud800"]) {
      // oxlint-disable-next-line no-await-in-loop -- each is a list of its own.
      expect((await read(() => ({ names: ["a"], next }))).answer).toStartWith("The answer is not one of");
    }
  });
});
