/** What the package reads of a text before it is sent: its blocks, its order and the predicates it names. */
import { describe, expect, test } from "bun:test";
import path from "node:path";
import { readText } from "../../src/reading";

/** A text, the names in it parted by blanks, its blocks, and whether an order stands in it without `first`. */
type Case = readonly [text: string, names: string, blocks: number, opensOrder: boolean];

const TEXTS: readonly Case[] = [
  [
    '{ q(func: eq(name, "A")) { n: name  a as age  b: count(friend) friend @facets(since) { name } pal @facets(eq(close, true)) @filter(eq(age, 5) OR has(x1)) (first: 3, orderasc: height) { uid } } }',
    "age friend height name pal x1",
    1,
    false,
  ],
  [
    'query q($a: string = "x", $b: int) { me(func: eq(name, $a), first: $b, orderasc: age) { name } }',
    "age name",
    1,
    false,
  ],
  [
    "{ var(func: has(friend)) { a as count(friend) m as math(a * 2 + sqrt(a)) } q(func: uid(m), orderdesc: val(m)) { name val(m) min(val(a)) } }",
    "friend name",
    1,
    false,
  ],
  ["{ q(func: type(Person)) { expand(Person) { name } } }", "name", 1, false],
  ["{ q(func: regexp(name, /^St.*(x|y)$/i)) { name@en:fr:. } }", "name", 1, false],
  ["{ q(func: near(loc, [-122.4, 37.7], 1000)) { name } }", "loc name", 1, false],
  ["{ q(func: has(friend)) @cascade(name, age) @normalize { nickname: name } }", "age friend name", 1, false],
  ["{ q(func: has(friend)) @recurse(depth: 5, loop: false) { name friend } }", "friend name", 1, false],
  [
    "query q($v: float32vector) { q(func: similar_to(vec, 3, $v)) { v as vec d: math(sqrt((v - $v) dot (v - $v))) } }",
    "vec",
    1,
    false,
  ],
  [
    "{ q(func: has(name)) { ...f } } fragment f { name age kids { ...g } } fragment g { nick }",
    "age kids name nick",
    1,
    false,
  ],
  [
    "{ a as var(func: has(name)) q(func: uid(a)) @filter(uid_in(friend, uid(a)) AND NOT has(x2)) { name } }",
    "friend name x2",
    1,
    false,
  ],
  ["{ q(func: eq(count(friend), 5)) @filter(eq(val(z), 5)) { uid } }", "friend", 1, false],
  ["{ q(func: has(age)) @groupby(age, city) { count(uid) a as max(height) } }", "age city height", 1, false],
  ['{ q(func: eq(name, ["a", "b"]), orderasc: name@en) { name } }', "name", 1, true],
  ["{ q(func: has(name), first: 10) { friend (orderasc: age) (first: 5) { uid } } }", "age friend name", 1, true],
  ["{ q(func: gt(count(~friend), 2)) { ~friend { name } <~friend> (first: 2) { uid } } }", "friend name", 1, false],
  ['{ q(func: alloftext(name@en, "x y"), orderasc: age, after: 0x5, offset: 10) { uid } }', "age name", 1, true],
  [
    '{ q(func: has(name)) @filter(type(Person)) { type: dgraph.type pwd: checkpwd(password, "x") } }',
    "dgraph.type name password",
    1,
    false,
  ],
  ["{ q(func: has(name)) { expand(_all_) @filter(eq(x3, 1)) (first: 10) { uid } } }", "name x3", 1, false],
  ["{ q(func: has(name)) { friend @facets(f as since, orderdesc: weight) { uid } } }", "friend name", 1, false],
  ["{ q(func: has(name)) { c: count(friend @filter(has(age))) count(~boss) } }", "age boss friend name", 1, false],
  ["{ shortest(from: 0x1, to: 0x2) { friend @facets(weight) } }", "friend", 1, false],
  ["{ q(func: has(name)) { name@* name@. nick@tr:en } } # has(nope) { nope2 }", "name nick", 1, false],
  ['{ q(func: eq(<film/name>, "x")) { <film/name> <http://x.y/z> } }', "film/name http://x.y/z", 1, false],
  ["{ q(func: has(name)) { s: sum(val(x)) count: count(friend) avg(val(x)) } }", "friend name", 1, false],
  [
    "{ a(func: has(name)) { name } b(func: has(age), orderdesc: age, first: 3) { age } var(func: has(x4)) { k as x4 } }",
    "age name x4",
    2,
    false,
  ],
  ["{ q(func: between(age, 10, 20), orderasc: age, orderdesc: name) { age } }", "age name", 1, true],
  ['{ q(func: has(name)) @filter(anyofterms(name, "a (b) { c }") and le(age, 3)) { name } }', "age name", 1, false],
  ["schema(pred: [name, age]) { type index }", "", 1, false],
  ["schema {}", "", 2, false],
  ['{ q(func: has(name)) { friend @filter(ge(since, "2020")) @facets { name } } }', "friend name since", 1, false],
  ["{ q(func: uid(0x1)) { name: val(x) total: math(1 + a / b) } }", "", 1, false],
  ["{ q(func: has(name), orderasc: val(x)) { a: friend { b: name } } }", "friend name", 1, false],
  ["{ var(func: has(name)) { L as age } me(func: uid(L), orderasc: val(L), first: 2) { age } }", "age name", 1, false],
  [
    "query all($a: int = 3) { q(func: has(name), first: $a, offset: 2) @filter(eq(age, $a)) { name } }",
    "age name",
    1,
    false,
  ],
  ["{ q(func: has(name)) { friend(first: -2, orderasc: age) { uid } } }", "age friend name", 1, false],
  ["{ q(func: has(name)) @filter(NOT (has(a1) OR has(a2))) { uid } }", "a1 a2 name", 1, false],
  ["{ q(func: has(name)) @ignorereflex { friend { friend { name } } } }", "friend name", 1, false],
  ["{ q(func: has(name)) @cascade { friend @cascade(name) { name } } }", "friend name", 1, false],
  ["{ q(func: has(name)) { friend @normalize { n: name } } }", "friend name", 1, false],
  ['{ q(func: eq(dgraph.type, "Person")) { uid } }', "dgraph.type", 1, false],
  ['{ q(func: uid("0x1","0x2")) { uid name } }', "name", 1, false],
  ["{ q(func: has(name)) { name @lang:x } }", "name", 1, false],
  ["{ q(func: has(İsim)) { İsim <şehir> } }", "İsim şehir", 1, false],

  // A facet has no predicate's name, and neither has a value variable, also where a predicate is called so.
  [
    '{ q(func: has(name)) { friend @facets(eq(close, true) AND ge(w, 0.5)) { boss @facets(eq(kind, "x")) { name } } } }',
    "boss friend name",
    1,
    false,
  ],
  [
    "{ var(func: has(name)) { height as age } q(func: uid(height), orderasc: val(height)) { val(height) uid } }",
    "age name",
    1,
    false,
  ],
  ["{ q(func: has(age)) {\n v as age\n  w: math(\n    v * 2 /\n    (height + 1)\n  )\n boss } }", "age boss", 1, false],
  ['{ q(func: has(name)) { # a brace { in words, and "half a quote\n name # }\n age } }', "age name", 1, false],
  // A block may be called as a function or a directive is.
  ["{ type(func: has(name), orderasc: age) { uid } }", "age name", 1, true],
  ['{ count(func: eq(name, "A")) { age } uid(func: has(boss)) { boss } }', "age boss name", 2, false],
  ["{ val(func: has(name)) @filter(eq(count(friend), 2)) { math: height } }", "friend height name", 1, false],
  ["{ q(func: has(name)) { Type (orderasc: age) { uid } len (first: 2) { uid } } }", "Type age len name", 1, true],
  // A limit of nothing is none.
  ["{ q(func: has(name), orderasc: age, first: 0) { uid } }", "age name", 1, true],
  ["{ q(func: has(name)) { friend (orderdesc: age) { uid } } }", "age friend name", 1, true],
  ["{ q(func: has(name)) { friend @normalize (orderdesc: age) { n: nick } } }", "age friend name nick", 1, true],
  // Dgraph takes the directives of a block in capital letters too.
  ["{ q(func: has(name)) @FILTER(eq(age, 1)) @Cascade(x1) @groupBy(x2) { count(uid) } }", "age name x1 x2", 1, false],
  ["# first\nschema {}", "", 2, false],
  ["schema(type: Person) {}", "", 1, false],
  ["{ me() { min(val(x)) } }", "", 1, false],
  ["{ var(func: has(name)) { x as age } }", "age name", 0, false],
  ["", "", 0, false],
];

describe("the names, the blocks and the order of a text", () => {
  test.each(TEXTS as [...Case][])("%s", (text, names, blocks, opensOrder) => {
    const read = readText(text);
    expect(read.names.toSorted()).toEqual(names.split(" ").filter(Boolean).toSorted());
    expect({ blocks: read.blocks, opensOrder: read.opensOrder }).toEqual({ blocks, opensOrder });
  });
});

test.each([
  ["{ q(func: type(A)) { expand(_all_) } }", true],
  ["{ q(func: type(A)) { expand (A) { uid } } }", true],
  ['{ q(func: eq(name, "expand(_all_)")) { expand } } # expand(_all_)', false],
])("whether it expands: %s", (text, expands) => {
  expect(readText(text).expands).toBe(expands);
});

test.each<[string, string]>([
  ["{ q(func: has(price), orderasc: price) { price } }", ""],
  ["{ q(func: has(name)) { count(uid) } }", "count"],
  ["{ q(func: has(name)) { name total: count(uid) friend { n: name <all>: count( uid ) } } }", "total all"],
  ["{ q(func: has(name)) { a as count(uid) } p(func: uid(a)) { count(uid) uid } }", "count"],
  ["{ q(func: has(name)) { ...f } } fragment f { in_f: Count(<uid>) }", "in_f"],
  ["{ q(func: has(name)) { c: count(friend) d: count(friend @filter(uid(0x1))) } }", ""],
  ["{ count(func: uid(0x1)) @filter(eq(count(uid), 1000)) { uid } }", ""],
  ["schema {}", ""],
])("the names %s counts by", (text, counts) => {
  expect(readText(text).counts).toEqual(counts.split(" ").filter(Boolean));
});

test.each([
  ["{ q(func: has(name), offset: 5) { name } }", true],
  ["query q($o: int) { q(offset: $o, func: HAS(<name>), orderasc: age) { name } }", true],
  ["{ v as var(func: has(name), offset: 5) { uid } q(func: uid(v), first: 5) { name } }", true],
  ["{ q(func: has(name), offset: 5, first: 0) { name } }", true],
  ["{ q(func: has(name), offset: 5, first: 10) { name } }", false],
  ["{ q(func: has(name), offset: 0) { name } }", false],
  ["{ q(func: has(name)) { friend (offset: 5) { uid } } }", false],
  ["{ q(func: ge(age, 1), offset: 5) @filter(has(name)) { name } }", false],
])("whether a block of has() passes nodes over and has no first: %s", (text, passesOver) => {
  expect(readText(text).passesOver).toBe(passesOver);
});

test("a function is one in capital letters too, as Dgraph reads it", () => {
  const { names, expands } = readText(
    "{ q(func: HAS(name)) @filter(EQ(Count(friend), 2)) { COUNT(uid) n: Count(pal) Val(x) MIN(age) Expand(_all_) } }",
  );
  expect({ names: names.toSorted(), expands }).toEqual({ names: ["age", "friend", "name", "pal"], expands: true });
});

test("a text that never ends is read as far as it goes", () => {
  for (const text of [
    '{ q(func: eq(name, "A',
    "{ q(func: has(name)",
    "}}))]]",
    "{ q(func: regexp(name, /^a",
    "<",
    "\\",
  ]) {
    expect(() => readText(text)).not.toThrow();
  }
});

test("the longest text of one sign, or of a few repeated, is read in a part of a second", () => {
  const probe = path.join(import.meta.dir, "../helpers/reading-probe.ts");
  const { exitCode, stdout } = Bun.spawnSync([process.execPath, probe], { timeout: 30_000, stderr: "inherit" });
  expect(exitCode).toBe(0);
  const slow = (JSON.parse(stdout.toString()) as [string, number][]).filter(([, ms]) => ms > 500);
  expect(slow).toEqual([]);
}, 40_000);
