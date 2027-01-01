/** The namespaces of the tree: which requests a walk takes, and where it ends. */
import { describe, expect, test } from "bun:test";
import type { Send } from "../../src/client";
import { IcebergError, toThrown } from "../../src/errors";
import { walk } from "../../src/walk";

type Name = readonly string[];

/** A walk over `names`, each of which has its parents among them. `answersAll` answers every depth to one request. */
async function walked(
  names: readonly Name[],
  {
    namespace,
    answersAll = false,
    refuse,
  }: {
    readonly namespace?: Name;
    readonly answersAll?: boolean;
    readonly refuse?: (parent: Name) => number | undefined;
  } = {},
) {
  let asked = 0;
  let out = 0;
  let most = 0;
  const send: Send = async (request) => {
    asked += 1;
    out += 1;
    most = Math.max(most, out);
    await Promise.resolve();
    out -= 1;
    const parent = request.name === "namespaces" ? (request.parent ?? []) : [];
    const status = refuse?.(parent);
    if (status !== undefined) throw new IcebergError("permission", "refused", { status, type: "X" });
    const isBelow = (name: Name): boolean =>
      parent.every((part, at) => part === name[at]) &&
      (answersAll ? name.length > parent.length : name.length === parent.length + 1);
    return { body: { namespaces: names.filter(isBelow) }, bytes: 1, parts: 1 };
  };
  const answer = await walk({ send, canAsk: () => true, namespace }).catch((error: unknown) => toThrown(error));
  const containers = Array.isArray(answer) ? answer : undefined;
  return {
    names: containers?.map(({ name }) => name as string),
    defaults: containers?.filter(({ isSessionDefault }) => isSessionDefault === true).map(({ name }) => name as string),
    message: answer instanceof Error ? answer.message : undefined,
    asked,
    most,
  };
}

const flat = (count: number): readonly Name[] =>
  Array.from({ length: count }, (_, at) => [`n${String(at).padStart(5, "0")}`]);

describe("a walk", () => {
  test("finds the namespaces of every depth, by one request for each", async () => {
    const names = [["a"], ["a", "b"], ["a", "b", "c.d"], ["e"]];
    for (const answersAll of [false, true]) {
      // oxlint-disable-next-line no-await-in-loop -- each is a walk of its own.
      const { names: found, asked, defaults } = await walked(names, { answersAll });
      expect(found).toEqual(["a", "a.b", 'a.b."c.d"', "e"]);
      expect(asked).toBe(5);
      expect(defaults).toEqual([]);
    }
  });

  test("begins with the namespace of the connection", async () => {
    const names = [["a"], ["a", "b"], ["a", "b", "c"], ["e"]];
    expect(await walked(names, { namespace: ["a", "b"] })).toMatchObject({
      names: ["a.b", "a.b.c"],
      defaults: ["a.b"],
      asked: 2,
    });
  });

  test("opens the only namespace by itself", async () => {
    expect((await walked([["a"]])).defaults).toEqual(["a"]);
    expect((await walked([])).names).toEqual([]);
  });

  test("asks for four at a time", async () => {
    expect((await walked(flat(50))).most).toBe(4);
  });

  test("shows the first level alone where it has more than 499 names", async () => {
    const at = await walked(flat(499));
    expect([at.names?.length, at.asked]).toEqual([499, 500]);
    const over = await walked([...flat(500), ["n00000", "below"]]);
    expect([over.names?.length, over.asked]).toEqual([500, 1]);
  });

  test("sends no more than 500 requests", async () => {
    const names = [...flat(300), ...flat(300).map((name) => [...name, "below"])];
    const { message, asked } = await walked(names);
    expect(message).toStartWith("The namespaces of this catalog take more than 500 requests to list");
    expect(asked).toBe(301);
  });

  test("ends where there are more than 10,000", async () => {
    const names = [["a"], ...Array.from({ length: 10_000 }, (_, at) => ["a", String(at)])];
    expect((await walked(names)).message).toStartWith("This catalog has more than 10,000 namespaces");
    expect((await walked(flat(10_001))).message).toStartWith("This catalog has more than 10,000 namespaces");
  });

  test("goes on where one namespace is refused, and not where the catalog is", async () => {
    const names = [["a"], ["a", "x"], ["b"], ["b", "y"]];
    const one = await walked(names, { refuse: ([first]) => (first === "a" ? 403 : undefined) });
    expect(one.names).toEqual(["a", "b", "b.y"]);
    expect((await walked(names, { refuse: ([first]) => (first === "a" ? 503 : undefined) })).message).toBe("refused");
  });

  test("leaves out a name that has no spelling", async () => {
    expect((await walked([["a"], ["b\u0000"], ["c".repeat(1_025)], [""]])).names).toEqual(["a"]);
  });
});
