/** The editor's text: what is taken of each operation, what is sent of it, and what is refused before anything is. */
import { describe, expect, test } from "bun:test";
import { OPERATIONS, type OperationName } from "../../src/operations";
import { type EditorRequest, readRequest } from "../../src/request";

const taken = (text: string): EditorRequest => {
  const read = readRequest(text);
  if ("refusal" in read) throw new Error(read.refusal);
  return read;
};
const refused = (text: string): string => {
  const read = readRequest(text);
  if (!("refusal" in read)) throw new Error(`${text} was not refused`);
  expect(read.refusal).toEndWith("Nothing was sent.");
  return read.refusal;
};
const find = (members: string) => `{"find": {"db": "shop", "selector": {}${members}}}`;
const view = (members: string) => `{"view": {"db": "shop", "design": "main", "view": "v"${members}}}`;
const allDocs = (members: string) => `{"all_docs": {"db": "shop"${members}}}`;

/** One text of each operation, and what of it goes into the path and the body. */
const FORMS: Readonly<Record<OperationName, readonly [string, object]>> = {
  find: [
    '{"find":{"db":"shop","partition":"p","selector":{"a":1},"fields":["a"],"sort":["a"],"limit":5,"skip":2,"use_index":"i","allow_fallback":false,"conflicts":true,"update":false}}',
    {
      partition: "p",
      limit: 5,
      skip: 2,
      body: {
        ...{ selector: { a: 1 }, fields: ["a"], sort: ["a"], use_index: "i" },
        ...{ allow_fallback: false, conflicts: true, update: false },
      },
    },
  ],
  explain: ['{"explain":{"db":"shop","selector":{}}}', { body: { selector: {} } }],
  view: [
    '{"view":{"db":"shop","design":"a/b","view":"v","startkey":[1],"startkey_docid":"x","endkey":[1,{}],"endkey_docid":"y","reduce":true,"group":true,"group_level":0,"update":"lazy","skip":0}}',
    {
      design: "a/b",
      view: "v",
      skip: 0,
      body: {
        ...{ startkey: [1], startkey_docid: "x", endkey: [1, {}], endkey_docid: "y" },
        ...{ reduce: true, group: true, group_level: 0, update: "lazy" },
      },
    },
  ],
  all_docs: [
    '{"all_docs":{"db":"shop","keys":["a"],"inclusive_end":false,"descending":true,"include_docs":true}}',
    { body: { keys: ["a"], inclusive_end: false, descending: true, include_docs: true } },
  ],
  get: ['{"get":{"db":"shop","id":"_design/main","rev":"1-a"}}', { body: { id: "_design/main", rev: "1-a" } }],
  put: ['{"put":{"db":"shop","doc":{"_id":"a","n":1}}}', { docs: [{ _id: "a", n: 1 }] }],
  delete: ['{"delete":{"db":"shop","id":"a","rev":"1-a"}}', { docs: [{ _id: "a", _rev: "1-a", _deleted: true }] }],
  bulk_docs: [
    '{"bulk_docs":{"db":"shop","docs":[{},{"_id":"a","_rev":"1-a","_deleted":true}]}}',
    { docs: [{}, { _id: "a", _rev: "1-a", _deleted: true }] },
  ],
};

describe("a request", () => {
  test.each(Object.entries(FORMS))("%s", (operation, [text, sent]) => {
    const read = taken(text);
    const plain = JSON.parse(JSON.stringify(read)) as object;
    const { writes } = OPERATIONS[operation as OperationName];
    expect(plain).toMatchObject({ operation, db: "shop", writes, ...sent });
    // What stands in the path or bounds the result is not sent a second time.
    for (const name of ["db", "partition", "design", "view", "limit", "skip"]) {
      expect(read.body).not.toHaveProperty(name);
    }
  });

  test("keeps each number as it was typed, and a member named like the prototype", () => {
    const { body } = taken(find(',"sort":[]').replace("{}", '{"n":9007199254740993,"d":1.10,"__proto__":{"x":-0}}'));
    expect(JSON.stringify(body.selector)).toBe('{"n":9007199254740993,"d":1.10,"__proto__":{"x":-0}}');
    const { docs } = taken('{"put":{"db":"shop","doc":{"n":9007199254740993,"d":1.10,"o":{"__proto__":{"x":1E3}}}}}');
    expect(JSON.stringify(docs)).toBe('[{"n":9007199254740993,"d":1.10,"o":{"__proto__":{"x":1E3}}}]');
  });
});

describe("a text that is no request", () => {
  test.each([
    "",
    "SELECT 1",
    "[]",
    "null",
    "1",
    "{}",
    '{"find": []}',
    '{"find": null}',
    `${find("")} ${find("")}`,
    '{"find": {"db": "shop", "selector": {}}, "put": {"db": "shop", "doc": {}}}',
  ])("%#", (text) => {
    expect(refused(text)).toBe(
      'The editor takes one JSON request such as {"find": {"db": "shop", "selector": {}}}. Nothing was sent.',
    );
  });

  test("a member written twice", () => {
    expect(refused('{"find": {"db": "shop", "db": "shop2", "selector": {}}}')).toContain("names one member twice");
  });

  test("a text of more than 1 MiB", () => {
    expect(refused(find("").padEnd(1_048_577))).toContain("longer than 1 MiB");
    expect(taken(find("").padEnd(1_048_576)).operation).toBe("find");
  });

  test("another operation, shown on one line", () => {
    expect(refused('{"purge\\u2028": {}}')).toStartWith(
      "purge\\u2028 is not an operation of this editor. It takes find,",
    );
    expect(refused('{"constructor": {}}')).toStartWith("constructor is not an operation");
  });
});

describe("a member outside the operation's own", () => {
  const OUTSIDE = [
    "new_edits",
    "attachments",
    "bookmark",
    "stale",
    "r",
    "w",
    "att_encoding_info",
    "sorted",
    "__proto__",
  ];
  test.each(Object.keys(OPERATIONS) as OperationName[])("of %s", (operation) => {
    const [text] = FORMS[operation];
    for (const name of OUTSIDE) {
      const with_ = text.replace('"db":"shop"', `"db":"shop","${name}":false`);
      expect(refused(with_)).toStartWith(`${operation} takes no member ${name}. It takes db, `);
    }
  });
});

describe("the database", () => {
  test("is named by a text the package opens", () => {
    expect(refused('{"find": {"selector": {}}}')).toBe(
      "find needs db, the database's name as a text. Nothing was sent.",
    );
    for (const db of ["_users", "team/_replicator", "\\u005fusers"]) {
      expect(refused(`{"find": {"db": "${db}", "selector": {}}}`)).toContain("CouchDB's own databases");
    }
    expect(refused('{"put": {"db": "Shop", "doc": {}}}')).toContain("is not the name of a database");
  });
});

describe("the members of a read", () => {
  test.each<[string, string]>([
    [find(',"limit":0'), "limit is a whole number from 1."],
    [find(',"limit":1.5'), "limit is a whole number from 1."],
    [find(',"limit":"5"'), "limit is a whole number from 1."],
    [find(',"limit":9007199254740992'), "limit is a whole number from 1."],
    [find(',"skip":-1'), "skip is a whole number from 0."],
    [view(',"group_level":null'), "group_level is a whole number from 0."],
    [view(',"reduce":"false"'), "reduce is true or false."],
    [allDocs(',"include_docs":1'), "include_docs is true or false."],
    [find(',"update":"lazy"'), "update is true or false."],
    [view(',"update":"no"'), 'update is true, false or "lazy".'],
    [allDocs(',"keys":"a"'), "keys is a list."],
    [allDocs(',"keys":["a","b","a"]'), 'keys holds "a" twice.'],
    [view(',"keys":[[1,"x"],[1.0,"x"]]'), 'keys holds [1,"x"] twice.'],
    [allDocs(',"keys":["a"],"startkey":"a"'), "keys stands without key, startkey and endkey."],
    [view(',"key":1,"endkey":2'), "key stands without startkey and endkey."],
    [view(',"startkey_docid":"a"'), "startkey_docid needs startkey: alone it is ignored."],
    [view(',"endkey_docid":"a","startkey":1'), "endkey_docid needs endkey: alone it is ignored."],
    ['{"find": {"db": "shop"}}', "find needs selector, a JSON object; {} is every document."],
    ['{"explain": {"db": "shop", "selector": []}}', "explain needs selector, a JSON object; {} is every document."],
    ['{"view": {"db": "shop", "design": "d"}}', "view needs view, its name as a text."],
    ['{"view": {"db": "shop", "view": "d"}}', "view needs design, its name as a text."],
    [view(',"partition":1'), "view needs partition, its name as a text."],
    ['{"get": {"db": "shop"}}', "get needs id, the document's id as a text."],
    ['{"get": {"db": "shop", "id": ""}}', "get needs id, the document's id as a text."],
    ['{"get": {"db": "shop", "id": "a", "rev": 1}}', "rev is a text."],
  ])("%s", (text, sentence) => {
    expect(refused(text)).toBe(`${sentence} Nothing was sent.`);
  });

  test("names that make no path are refused in their own words", () => {
    expect(refused('{"view": {"db": "shop", "design": "_design/d", "view": "v"}}')).toStartWith(
      "design is the name after",
    );
    expect(refused(find(',"partition":".."'))).toStartWith("partition is a name of 1 to 1,000 characters");
  });

  test("a text search is refused wherever it stands, and its name as a value is not", () => {
    const deep = '{"$and":[{"a":1},{"$not":{"$text":"x"}}]}';
    expect(refused(find("").replace("{}", deep))).toStartWith("$text needs a text index");
    expect(taken(find("").replace("{}", '{"a":"$text"}')).operation).toBe("find");
  });

  test("members that belong together are taken", () => {
    expect(taken(view(',"key":1,"startkey_docid":"a","endkey_docid":"b"')).body).toHaveProperty("startkey_docid");
    expect(taken(allDocs(',"startkey":"a","endkey":"b"')).body).toHaveProperty("endkey");
  });
});

test("keys that a double would make equal are two, and a long one is cut in the sentence", () => {
  expect(taken(allDocs(',"keys":[9007199254740992,9007199254740993,"9007199254740993"]')).body).toHaveProperty("keys");
  const long = JSON.stringify("x".repeat(100));
  expect(refused(allDocs(`,"keys":[${long},${long}]`))).toBe(
    `keys holds "${"x".repeat(63)}... twice. Nothing was sent.`,
  );
});

test("a text that is nested too deep is told so, and its length alone bounds how many values it holds", () => {
  const nested = (levels: number) => find("").replace("{}", `{"a":${"[".repeat(levels)}${"]".repeat(levels)}}`);
  expect(taken(nested(97)).operation).toBe("find");
  expect(refused("[".repeat(200_000))).toStartWith("The JSON request is nested deeper");
  expect(refused(nested(98))).toBe("The JSON request is nested deeper than 100 levels. Nothing was sent.");
  expect(refused(`[${"0,".repeat(500_000)}0]`)).toStartWith("The editor takes one JSON request");
  expect(taken(`{"put":{"db":"shop","doc":{"n":[${'{"1":1},'.repeat(120_000)}0]}}}`).operation).toBe("put");
});

test("a write names its document and its revision", () => {
  expect(refused('{"delete": {"db": "shop", "id": "a"}}')).toStartWith("delete needs rev, the document's revision");
  expect(refused('{"delete": {"db": "shop", "id": "_design/a", "rev": "1-a"}}')).toContain("must not start with _");
  expect(refused('{"delete": {"db": "shop", "rev": "1-a"}}')).toContain("_id is a text");
  expect(refused('{"put": {"db": "shop"}}')).toStartWith("A document is a JSON object.");
  const many = (count: number) => `{"bulk_docs": {"db": "shop", "docs": [${Array(count).fill("{}").join()}]}}`;
  expect(taken(many(1_000)).docs).toHaveLength(1_000);
  for (const text of [many(0), many(1_001), '{"bulk_docs": {"db": "shop", "docs": {}}}']) {
    expect(refused(text)).toBe("docs is a list of 1 to 1,000 documents. Nothing was sent.");
  }
  expect(refused('{"bulk_docs": {"db": "shop", "docs": [{}, null]}}')).toBe(
    "Document 2: A document is a JSON object. Nothing was sent.",
  );
});
