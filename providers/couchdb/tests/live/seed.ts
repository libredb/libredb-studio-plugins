/** What a server is filled with: a shop, a name of every sign, partitions, values of every form, and users. */
import { makePassword, must, type Server, type SignIn } from "./stack";

const MANY = 5_000;
/** Documents whose first part of 500, 125 and 31 is larger than one answer may be. */
const LARGE = { documents: 20, characters: 2_000_000 } as const;

export interface Seeded {
  readonly users: Readonly<Record<"reader" | "stranger", SignIn>>;
}

const map = (emits: string) => `function (doc) { ${emits} }`;

const SHOP_DESIGN = {
  _id: "_design/main",
  language: "javascript",
  views: {
    by_type: { map: map("if (doc.type) emit(doc.type, doc.price);") },
    count: { map: map("emit([doc.type, doc.name], 1);"), reduce: "_count" },
  },
  validate_doc_update: 'function (doc) { if (doc.forbidden) throw({ forbidden: "not here" }); }',
};
const SIGNS_DESIGN = {
  _id: "_design/a/b",
  views: {
    "v/w": { map: map("emit(doc.n, 1);"), reduce: "_count" },
    id: { map: map("emit(doc._id, 1); emit(doc._id, 1); emit(doc._id, 1);") },
    "q?#%": { map: map("emit([1.5, doc._id], doc);") },
  },
};
export const SIGNS = "a/b+c(d)$-_9";
export const signs = `/${encodeURIComponent(SIGNS)}`;

/** The documents of `types` as they are written, since a parse would change their numbers. */
const TYPES = [
  '{"_id":"n","int":1,"big":9007199254740993,"neg":-9223372036854775808,"huge":123456789012345678901234567890,"dec":1.10,"one":1.0,"small":1.5e-10,"nzero":-0}',
  '{"_id":"n2","dec":0.1000000000000000055511151231257827,"e21":1e21,"e3":1E3,"t":3.14159265358979323846,"m":{"big":9007199254740993,"l":[1.0,12345678901234567890]}}',
  '{"_id":"p","constructor":"c","$":"d","v":1,"null":null,"b":true,"":"empty name","o":{"__proto__":{"x":1}}}',
  '{"_id":"uni","t":"\\u0000x\\ud83d\\ude00\\u202e","\\u00e9":"e"}',
  '{"_id":" sp ace?#&%+/","v":1}',
  '{"_id":"att","k":1,"_attachments":{"a.txt":{"content_type":"text/plain","data":"aGVsbG8="}}}',
  `{"_id":"deep","v":1,"d":${"[".repeat(300)}7${"]".repeat(300)}}`,
];

export async function seed(server: Server): Promise<Seeded> {
  const all = (documents: readonly object[]) => ({ docs: documents });
  const users = {
    reader: { user: "reader", password: makePassword() },
    stranger: { user: "stranger", password: makePassword() },
  };
  /* oxlint-disable no-await-in-loop -- one after the other, so each server is filled in one order. */
  for (const { user, password } of Object.values(users)) {
    await must(server, `PUT /_users/org.couchdb.user:${user}`, { name: user, password, roles: [], type: "user" });
  }
  for (const target of ["/shop", signs, "/types", "/empty", "/writes", "/many", "/large", "/events?partitioned=true"]) {
    await must(server, `PUT ${target}`);
  }
  const people = { names: ["reader"], roles: [] };
  for (const name of ["shop", "writes"]) {
    await must(server, `PUT /${name}/_security`, { admins: { names: [], roles: [] }, members: people });
  }
  /* oxlint-enable no-await-in-loop */
  await must(
    server,
    "POST /shop/_bulk_docs",
    all([
      SHOP_DESIGN,
      { _id: "p1", type: "product", name: "one", price: 1.1, tags: ["a", "b"] },
      { _id: "p2", type: "product", name: "two", price: 20, stock: { berlin: 3 } },
      { _id: "o/1", type: "order", total: 5, note: null },
      { _id: "o/2", type: "order", total: "5" },
    ]),
  );
  await must(server, "POST /shop/_index", { index: { fields: ["type", "price"] }, name: "by-type", ddoc: "idx" });
  await must(server, "POST /types/_bulk_docs", `{"docs":[${TYPES.join(",")}]}`);
  await must(
    server,
    `POST ${signs}/_bulk_docs`,
    `{"docs":[{"_id":"a"},{"_id":"b"},{"_id":"c"},{"_id":"d","n":9007199254740993},{"_id":"e","n":9007199254740992},{"_id":"f f/ü","n":{"a":[1,"x"]}},${JSON.stringify(SIGNS_DESIGN)}]}`,
  );
  await must(
    server,
    "POST /events/_bulk_docs",
    all([
      ...["p:1", "p:2", "p:3", "q:1"].map((_id, at) => ({ _id, n: (at % 3) + 1 })),
      { _id: "_design/d", views: { v: { map: map("emit(doc.n, 1);") } } },
    ]),
  );
  await must(server, "POST /writes/_bulk_docs", {
    new_edits: false,
    docs: [
      { _id: "cf", _rev: "1-aaa", v: "left" },
      { _id: "cf", _rev: "1-bbb", v: "right" },
      { _id: "half", _rev: "1-aaa", v: "left" },
      { _id: "half", _rev: "2-bbb", _deleted: true },
      { _id: "gone", _rev: "1-aaa", _deleted: true },
    ],
  });
  await must(server, "POST /many/_bulk_docs", {
    docs: [
      ...Array.from({ length: MANY }, (_, n) => ({ _id: `k${String(n).padStart(5, "0")}`, n, even: n % 2 === 0 })),
      { _id: "_design/m", views: { by_half: { map: map("emit(Math.floor(doc.n / 1000), null);") } } },
    ],
  });
  const text = "x".repeat(LARGE.characters);
  for (let at = 0; at < LARGE.documents; at += 5) {
    // oxlint-disable-next-line no-await-in-loop -- one request after the other, so their memory is never held together.
    await must(server, "POST /large/_bulk_docs", {
      docs: Array.from({ length: 5 }, (_, each) => ({ _id: `l${at + each + 10}`, text })),
    });
  }
  return { users };
}
