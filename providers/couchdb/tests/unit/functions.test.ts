/** The requests the tree writes: that each is one the editor's reader takes, and what a name can do to its text. */
import { expect, test } from "bun:test";
import { couchdbSelect, couchdbTable } from "../../src/functions";
import { listObjects } from "../../src/objects";
import { readRequest } from "../../src/request";
import { scripted } from "../helpers/scripted";

const columns = (...names: string[]) =>
  names.map((name) => ({ name, type: "string", nullable: true, isPrimary: false }));

function requestOf(text: string) {
  const request = readRequest(text);
  if ("refusal" in request) throw new Error(`${request.refusal} ${text}`);
  return request;
}

test("a click reads every document of a database, or the rows of a view", () => {
  expect(couchdbTable(["shop", "_all_docs"])).toBe('{"find": {"db": "shop", "selector": {}}}');
  expect(couchdbTable(["shop", "main/by_type"])).toBe(
    '{"view": {"db": "shop", "design": "main", "view": "by_type", "reduce": false}}',
  );
});

test("a generated query names the first fields whose names are plain", () => {
  expect(couchdbSelect(["shop", "_all_docs"], columns("_id", "_rev", "a.b", "type"))).toBe(`{
  "find": {
    "db": "shop",
    "selector": {},
    "fields": ["_id", "_rev", "type"]
  }
}`);
  const many = columns(...Array.from({ length: 30 }, (_, at) => `f${at}`));
  expect(requestOf(couchdbSelect(["d", "_all_docs"], many)).body.fields).toHaveLength(20);
});

test("without a plain field, and for a view, it is the click's request", () => {
  for (const names of [undefined, [], columns("a.b", "\\", "")]) {
    expect(couchdbSelect(["d", "_all_docs"], names)).toBe(couchdbTable(["d", "_all_docs"]));
  }
  expect(couchdbSelect(["d", "a/b"], columns("id", "key"))).toBe(couchdbTable(["d", "a/b"]));
});

test("the path of a listed view leads back to it, whatever its name holds, and none of its signs is hidden", async () => {
  const names = ["v/w", "%2F", "%252F%", 'a"}}\\', "\u202e\u2028", "__proto__"];
  const views = `{${names.map((name) => `${JSON.stringify(name)}:{"map":"m"}`).join(",")}}`;
  const { send } = scripted({
    designs: `{"rows":[{"id":"_design/a/%2F","doc":{"_id":"_design/a/%2F","views":${views}}}]}`,
  });
  const objects = await listObjects(send, ["d/e"], "view");
  const texts = objects.map(({ path }) => couchdbTable(path));
  expect(texts.map(requestOf).map(({ db, design, view }) => [db, design, view])).toEqual(
    names.map((name) => ["d/e", "a/%2F", name]),
  );
  expect(texts.join("")).not.toMatch(/[\u2028\u202e]/);
});
