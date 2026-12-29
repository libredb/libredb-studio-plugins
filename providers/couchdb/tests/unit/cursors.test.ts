/** How a read goes on: from which request, and that both versions answer that request with the rows that follow. */
import { describe, expect, test } from "bun:test";
import { firstCursor } from "../../src/cursors";
import { type EditorRequest, readRequest } from "../../src/request";
import { targetOf } from "../../src/routes";
import { captured, VERSIONS } from "../helpers/captures";
import { answerOf } from "../helpers/scripted";

function requestOf(text: string): EditorRequest {
  const request = readRequest(text);
  if ("refusal" in request) throw new Error(request.refusal);
  return request;
}
const start = (text: string) => firstCursor(requestOf(text));
const view = (members: string, name = "v/w") =>
  start(`{"view": {"db": "a/b+c(d)$-_9", "design": "a/b", "view": "${name}"${members}}}`);
const find = (members = "") => start(`{"find": {"db": "shop", "selector": {}${members}}}`);
const bodyOf = (cursor: ReturnType<typeof start> | undefined, count: number) => cursor?.request(count).body;

describe("a query", () => {
  test("goes on from the bookmark, and skips once", () => {
    const first = find(', "skip": 3');
    expect(bodyOf(first, 2)).toBe('{"selector":{},"skip":3,"limit":2}');
    const { rows, next } = first.advance(answerOf({ docs: [{ a: 1 }, { a: 2 }], bookmark: "B" }), 2);
    expect(rows).toEqual([{ a: 1 }, { a: 2 }]);
    expect(bodyOf(next, 5)).toBe('{"selector":{},"bookmark":"B","limit":5}');
  });

  test("ends with an answer of fewer documents than were asked for", () => {
    expect(find().advance(answerOf({ docs: [{}], bookmark: "B" }), 2).next).toBeUndefined();
    expect(find().advance(answerOf({ docs: [], bookmark: "nil" }), 2).next).toBeUndefined();
  });

  test.each([
    ["no list of documents", { bookmark: "B" }],
    ["a document that is none", { docs: [null], bookmark: "B" }],
    ["more documents than were asked for", { docs: [{}, {}], bookmark: "B" }],
    ["no place to go on from", { docs: [{}], bookmark: "nil" }],
    ["none at all", null],
  ])("an answer with %s is not CouchDB's", (_, said) => {
    expect(() => find().advance(answerOf(said), 1)).toThrow("CouchDB");
  });
});

describe.each(VERSIONS)("the rows of a view of CouchDB %s", (version) => {
  /** Every row to the end, two to a part, each request answered as the server was captured to answer it. */
  function walk(cursor: ReturnType<typeof start>, parts = Number.POSITIVE_INFINITY) {
    const rows: unknown[] = [];
    const bodies: string[] = [];
    let next: typeof cursor | undefined = cursor;
    while (next !== undefined && bodies.length < parts) {
      const request = next.request(2);
      bodies.push(request.body ?? "");
      const { path } = targetOf(request);
      const found = next.advance(captured(version, `POST ${path}`, request.body), 2);
      rows.push(...found.rows.map(({ id, value }) => id ?? value));
      ({ next } = found);
    }
    return { rows, bodies };
  }

  test("go on from the key and the id of the row that follows, one that a double would change too", () => {
    const { rows, bodies } = walk(view(', "reduce": false'));
    expect(rows).toEqual(["a", "b", "c", "d", "e", "f f/ü"]);
    expect(bodies[1]).toBe('{"reduce":false,"startkey":null,"startkey_docid":"c","limit":3}');
  });

  test("a descending read goes on the same way", () => {
    const { rows } = walk(view(', "reduce": false, "descending": true'), 1);
    expect(rows).toEqual(["f f/ü", "e"]);
  });

  test("a key stays, and still ends the read", () => {
    expect(walk(view(', "reduce": false, "key": null')).rows).toEqual(["a", "b", "c"]);
  });

  test("reduced rows, and those of a list of keys, go on by their number", () => {
    const groups = walk(view(', "group": true'));
    expect(groups.rows).toEqual([3, 2, 1]);
    expect(groups.bodies[1]).toBe('{"group":true,"skip":2,"limit":3}');
    const keys = view(', "reduce": false, "keys": [null, 9007199254740992]');
    expect(walk(keys, 2).rows).toEqual(["a", "b", "c", "d"]);
  });

  test("a document that emits one key several times loses and repeats none", () => {
    const { rows, bodies } = walk(view("", "id"), 3);
    expect(rows).toEqual(["a", "a", "a", "b", "b", "b"]);
    expect(bodies.slice(1)).toEqual([
      '{"startkey":"a","startkey_docid":"a","skip":1,"limit":4}',
      '{"startkey":"b","startkey_docid":"b","limit":4}',
    ]);
  });

  test("the documents of a database go on from their id", () => {
    const { rows, bodies } = walk(start('{"all_docs": {"db": "a/b+c(d)$-_9"}}'), 2);
    expect(rows).toEqual(["_design/a/b", "a", "b", "c"]);
    expect(bodies[1]).toBe('{"startkey":"b","limit":3}');
  });
});

describe("rows", () => {
  const rows = (...pairs: (readonly [unknown, unknown])[]) =>
    answerOf({ total_rows: 9, rows: pairs.map(([key, id]) => ({ key, id, value: 1 })) });

  test("of one key and id are counted over the border of a part", () => {
    const run = (count: number) => rows(...Array.from({ length: count }, () => ["k", "a"] as const));
    let cursor = view("");
    for (const [at, skip] of [1, 3, 5].entries()) {
      // One row more is asked for after the first part: the one that was read last.
      const { rows: read, next } = cursor.advance(run(at === 0 ? 3 : 4), 2);
      expect(read).toHaveLength(2);
      expect(bodyOf(next, 2)).toBe(`{"startkey":"k","startkey_docid":"a","skip":${skip},"limit":4}`);
      cursor = next as typeof cursor;
    }
    const { next } = cursor.advance(rows(["k", "a"], ["k", "a"], ["k", "b"], ["k", "b"]), 2);
    expect(bodyOf(next, 1)).toBe('{"startkey":"k","startkey_docid":"b","limit":3}');
  });

  test("whose run is shorter by now are asked for again from their key, and what was read of the run is left out", () => {
    const { next } = view("").advance(rows(["k", "a"], ["k", "a"], ["k", "a"]), 2);
    // Two of the three rows are gone, so the one the answer should start with is not there.
    const missed = next?.advance(rows(["k", "b"], ["l", "c"]), 2);
    expect(missed?.rows).toEqual([]);
    expect(bodyOf(missed?.next, 2)).toBe('{"startkey":"k","startkey_docid":"a","limit":3}');
    const again = missed?.next?.advance(rows(["k", "a"], ["k", "b"], ["l", "c"]), 2);
    expect(again?.rows.map(({ id }) => id)).toEqual(["b"]);
    expect(bodyOf(again?.next, 2)).toBe('{"startkey":"l","startkey_docid":"c","limit":3}');
    expect(missed?.next?.advance(rows(["k", "a"]), 2)).toEqual({ rows: [], next: undefined });
  });

  test("that were read, and fill the whole answer when it is asked for again, are passed over", () => {
    const run = rows(["k", "a"], ["k", "a"], ["k", "a"]);
    const { next } = view("").advance(run, 2);
    const missed = next?.advance(rows(), 2).next;
    const passed = missed?.advance(run, 2);
    expect(passed?.rows).toEqual([]);
    expect(bodyOf(passed?.next, 2)).toBe('{"startkey":"k","startkey_docid":"a","skip":2,"limit":4}');
    const end = passed?.next?.advance(rows(["k", "a"], ["k", "a"], ["k", "b"]), 2);
    expect([end?.rows.map(({ id }) => id), end?.next]).toEqual([["b"], undefined]);
  });

  test("of one document whose two keys are written differently and equal to the server go on by their number", () => {
    const [composed, decomposed] = ["\u00e9", "e\u0301"];
    const { next } = view("").advance(rows([composed, "a"], [decomposed, "a"]), 1);
    // The server starts at the first key that is equal to it.
    const found = next?.advance(rows([composed, "a"], [decomposed, "a"]), 1);
    expect(found?.rows).toEqual([]);
    expect(bodyOf(found?.next, 1)).toBe('{"skip":1,"limit":2}');
  });

  test("of one document whose keys are written differently and equal to the server come once each, in any order", () => {
    const spellings = ["\u212b", "\u00c5", "A\u030a"];
    const isEqual = (one: string, other: string) => one.normalize() === other.normalize();
    /** What a server answers that starts at the first row whose key is equal to `startkey`. */
    const served = (all: readonly (readonly [string, string])[], body: string) => {
      const { startkey, startkey_docid: id, skip = 0, limit } = JSON.parse(body);
      const first = startkey === undefined ? 0 : all.findIndex(([key, of]) => isEqual(key, startkey) && of === id);
      return answerOf({
        rows: all
          .map(([key, of], value) => ({ key, id: of, value }))
          .slice(first + skip)
          .slice(0, limit),
      });
    };
    const wrong: unknown[] = [];
    for (let order = 0; order < 3 ** 7; order += 1) {
      const keys = Array.from({ length: 7 }, (_, at) => spellings[Math.floor(order / 3 ** at) % 3] as string);
      const all = [["0", "a"], ...keys.map((key) => [key, "a"]), ["b", "a"], ["b", "a"], ["b", "b"]] as [
        string,
        string,
      ][];
      for (const count of [1, 2, 3, 4]) {
        const read: unknown[] = [];
        let next: ReturnType<typeof start> | undefined = view("");
        for (let asked = 0; next !== undefined && asked < 40; asked += 1) {
          const found: ReturnType<typeof next.advance> = next.advance(served(all, bodyOf(next, count) ?? ""), count);
          read.push(...found.rows.map(({ value }) => value));
          ({ next } = found);
        }
        if (next !== undefined || read.join() !== [...all.keys()].join()) wrong.push({ keys, count, read });
      }
    }
    expect(wrong.slice(0, 3)).toEqual([]);
  });

  test("of a document go on from the key where a part ends inside its repeated rows, behind another key of it", () => {
    const { rows: read, next } = view("").advance(rows([1, "a"], [2, "a"], [2, "a"]), 2);
    expect(read.map(({ key }) => key)).toEqual([1]);
    expect(bodyOf(next, 2)).toBe('{"startkey":2,"startkey_docid":"a","limit":3}');
    expect(next?.advance(rows([2, "a"], [2, "a"]), 2)).toMatchObject({
      rows: [{ key: 2 }, { key: 2 }],
      next: undefined,
    });
  });

  test("of one document alone behind the skip of the text go on by their number, since equal rows may stand before it", () => {
    const { rows: read, next } = view(', "skip": 1').advance(rows([1, "a"], [1, "a"]), 1);
    expect(read).toHaveLength(1);
    expect(bodyOf(next, 1)).toBe('{"skip":2,"limit":2}');
  });

  test("replace the start of the text, and the first request alone skips what the text says", () => {
    const first = view(', "startkey": [1], "startkey_docid": "x", "endkey": [9], "skip": 7');
    expect(bodyOf(first, 1)).toBe('{"startkey":[1],"startkey_docid":"x","endkey":[9],"skip":7,"limit":2}');
    const { next } = first.advance(rows([[1], "x"], [[2], "y"]), 1);
    expect(bodyOf(next, 1)).toBe('{"startkey":[2],"startkey_docid":"y","endkey":[9],"limit":2}');
  });

  test("without a place to start from go on by their number to the end, after what the text skips", () => {
    const first = view(', "skip": 7');
    const { next } = first.advance(rows([1, "a"], [2, undefined]), 1);
    expect(bodyOf(next, 1)).toBe('{"skip":8,"limit":2}');
    expect(bodyOf(next?.advance(rows([2, "b"], [3, "c"]), 1).next, 1)).toBe('{"skip":9,"limit":2}');
  });

  test("whose answer was not read whole go on by their number, since a key may be cut", () => {
    const deep = `${"[".repeat(200)}${"]".repeat(200)}`;
    const answer = answerOf(`{"rows":[{"id":"a","key":1},{"id":"b","key":${deep}}]}`);
    expect(answer.cut).toBe(true);
    expect(bodyOf(view("").advance(answer, 1).next, 1)).toBe('{"skip":1,"limit":2}');
  });
});

test("only a read that waits for an index says so when it is late, and not where the text reads what is there", () => {
  const late = (cursor: ReturnType<typeof start>) => cursor.request(1).late;
  for (const waits of [find(), view(""), find(', "update": true'), view(', "update": true')])
    expect(late(waits)).toContain('write "update": false');
  for (const waitsNot of [find(', "update": false'), view(', "update": "lazy"'), start('{"all_docs": {"db": "a"}}')]) {
    expect(late(waitsNot)).toBeUndefined();
  }
});
