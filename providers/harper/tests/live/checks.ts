/** The live checks of one server of a release, run on the built bundle by harper-live.ts. */
import {
  check,
  close,
  context,
  equal,
  finish,
  impl,
  type Loose,
  open,
  pause,
  readInput,
  refusal,
  relay,
} from "./harness";
import { run, runtime, seen, unhandled } from "./harness";
import { MANY, seedMany, type User } from "./seed";
import { ADMIN, serverAt } from "./server";
import type { Stack } from "./stack";

const stack = readInput<Stack>();
const { version, password } = stack;
const isBefore54 = version.startsWith("5.3.");
const server = serverAt(stack.port, password);
const signIn = (user: User | typeof ADMIN = ADMIN) => ({ user, password });
const opened = (user: User | typeof ADMIN = ADMIN, policy: object = {}) => open(stack.port, signIn(user), { policy });
const handle = await opened();
const reader = await opened(ADMIN, { readOnly: true });
console.log(`Harper ${version} under ${runtime}`);

const tree = (request: object, own = handle) => impl.objects.tree(own, request, context());
const countOf = async (table: string) => (await server.sql(`SELECT COUNT(*) AS n FROM ${table}`))[0]?.n;
const cautionsOf = async (own: Loose) =>
  (await impl.testConnection.check(own, context())).cautions.map(({ id }: Loose) => id);
const NOTHING_SENT = "Nothing was sent.";
const NOT_SEEN = "It is not there, or this user may not see it.";

/** The first page of `statement` and those behind it, each asked for by itself. */
async function pagesOf(statement: string, limit: number) {
  const pages: Record<string, Loose>[][] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one page after the other.
    const { rows } = await run(handle, statement, { page: { offset: pages.length * limit, limit } });
    if (rows.length > 0) pages.push(rows);
    if (rows.length < limit) return pages;
  }
}

await check("an open and a health tell the version, and a wrong password is refused", async () => {
  equal((await impl.health(handle, context())).description, `Harper ${version}`);
  equal(await cautionsOf(handle), []);
  const refused = "The server refused the user or the password.";
  equal(await refusal(open(stack.port, { user: ADMIN, password: "wrong" })), refused);
  equal(await refusal(open(stack.port, { user: "nobody", password })), refused);
});

await check("TLS: verified with the server's own authority, and refused by another one", async () => {
  const over = (tls: object, port = stack.secure) => open(port, signIn(), { tls });
  for (const mode of ["verify-ca", "verify-full"]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    const secure = await over({ mode, caCert: stack.ca });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    equal((await run(secure, "SELECT 1 AS n")).rows, [{ n: 1 }]);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await close(secure);
  }
  const UNVERIFIED = "The server's certificate could not be verified";
  equal((await refusal(over({ mode: "verify-full", caCert: stack.otherCa }))).startsWith(UNVERIFIED), true);
  equal((await refusal(over({ mode: "verify-system" }))).startsWith(UNVERIFIED), true);
  const plain = await refusal(over({ mode: "require" }, stack.port));
  equal(plain.startsWith("The server does not speak TLS on this port."), true);
  equal((await refusal(open(stack.secure, signIn()))).includes("The port may speak TLS"), true);
});

await check("every type of value arrives as it is stored", async () => {
  const { rows } = await run(handle, "SELECT * FROM shop.typed");
  const of = (id: string) => rows.find((row) => row.id === id) as Loose;
  const { __createdtime__: created, ...plain } = of("p");
  equal(created, undefined);
  equal(
    Object.fromEntries(Object.entries(plain).filter(([, value]) => value !== null)),
    Object.fromEntries(
      Object.keys(plain)
        .filter((name) => plain[name] !== null)
        .map((name) => [
          name,
          (
            {
              ...{ id: "p", i: 7, l: 9_007_199_254_740_991, f: 1.5, b: 12, s: "it's", on: true },
              ...{ d: "2026-12-29T10:11:12.345Z", a: { x: [1, null] } },
            } as Loose
          )[name],
        ]),
    ),
  );
  equal([of("b1").b, of("b2").b], [BigInt("9223372036854775807"), "-123456789012345678901234567890"]);
  equal([of("y1").y, of("y1").bl], [new TextEncoder().encode("hello"), "large"]);
  equal(of("s1").s, "\u0130zmir \ud835\udc00");
  equal((await run(handle, "SELECT id FROM shop.typed WHERE b = '9223372036854775807'")).rows, [{ id: "b1" }]);
  equal((await run(handle, "SELECT ID FROM shop.dog")).warnings, [
    "No row holds an attribute of these names. Harper compares names by case.",
  ]);
});

const MAY_LEAVE_OUT =
  "Harper can leave rows out of a write without a WHERE, and out of COUNT(*) too. Compare the number of changed rows with what SELECT * FROM table ORDER BY key answers.";

await check("the changed rows are told, and those that were left out", async () => {
  const told = async (sql: string) => {
    const { changed, warnings } = await run(handle, sql);
    return [changed, ...warnings];
  };
  equal(await told("INSERT INTO shop.made (id, a) VALUES (1, 'x'), (2, 'it''s'), (3, 'y')"), [3]);
  const LEFT_OUT = "1 row was left out: a row with its key exists.";
  equal(await told("INSERT INTO shop.made (id, a) VALUES (3, 'z'), (4, 'z')"), [1, LEFT_OUT]);
  equal(await told("UPDATE shop.made SET a = 'new', more = 5 WHERE id = 1"), [1]);
  equal(await told("UPDATE shop.made SET a = 'new' WHERE id = 99"), [0]);
  equal(await told("DELETE FROM shop.made WHERE id = 3"), [1]);
  equal((await run(handle, "SELECT id, a, more FROM shop.made WHERE id = 1")).rows, [{ id: 1, a: "new", more: 5 }]);
  equal(await told("UPDATE shop.made SET a = 'all'"), [3, MAY_LEAVE_OUT]);
  equal(await countOf("shop.made"), 3);
});

await check("a cell is edited: the row is looked up by its key, and a number stays one", async () => {
  await run(handle, "INSERT INTO shop.made (id, a) VALUES ('k', 1.5)");
  const { rows } = await run(
    handle,
    "SELECT `id`, COUNT(*) AS `key_rows` FROM `shop`.`made` WHERE `id` IN ('k') GROUP BY `id`",
  );
  equal(rows, [{ id: "k", key_rows: 1 }]);
  equal((await run(handle, "UPDATE `shop`.`made` SET `a` = -2 WHERE `id` = 'k'")).changed, 1);
  equal((await run(handle, "SELECT a FROM shop.made WHERE id = 'k'")).rows, [{ a: -2 }]);
  equal((await run(handle, "DELETE FROM shop.made WHERE id = 'k'")).changed, 1);
});

await check("a write is held to the table: its columns, their types and its key", async () => {
  const before = (await run(handle, "SELECT * FROM shop.dog ORDER BY id")).rows;
  for (const text of [
    "UPDATE shop.dog SET id = '9' WHERE id = '1'",
    "UPDATE shop.dog SET name = 'x', id = '9'",
    "UPDATE shop.dog SET name = Rex WHERE id = '1'",
    "UPDATE shop.dog SET name = 'x' WHERE age = '3'",
    "DELETE FROM shop.dog WHERE name = 5",
    "DELETE FROM shop.dog WHERE name = 'true'",
    "DELETE FROM shop.dog WHERE id = ''",
    "DELETE FROM shop.dog WHERE NAME = 'Rex'",
    "DELETE FROM shop.dog WHERE name > 'A'",
    `DELETE FROM shop.dog WHERE id = '${"k".repeat(257)}'`,
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one text after the other.
    const said = await refusal(run(handle, text));
    if (!said.endsWith(NOTHING_SENT)) throw new Error(`${text}: ${said}`);
  }
  equal((await run(handle, "SELECT * FROM shop.dog ORDER BY id")).rows, before);
});

await check("a write of the form that is sent changes the rows it names", async () => {
  const changed = async (text: string) => (await run(handle, text)).changed;
  const ids = async () => (await run(handle, "SELECT id FROM shop.made ORDER BY id")).rows.map(({ id }) => id);
  const kept = await ids();
  equal(await changed("INSERT INTO shop.made (id, a) VALUES (11, 1), (12, '1'), (13, TRUE), (14, 'x'), (15, NULL)"), 5);
  equal(await changed("UPDATE shop.made SET a = 2 WHERE a = 1"), 1);
  equal(await changed("DELETE FROM shop.made -- one of them\rWHERE id = 11"), 1);
  equal(await changed("DELETE FROM shop.made WHERE a = TRUE AND id = 13"), 1);
  equal(await changed("DELETE FROM shop.made WHERE a IN ('x', 'y')"), 1);
  equal(await ids(), [...kept, 12, 15]);
  equal(await changed("DELETE FROM shop.made WHERE id = 12"), 1);
  equal(await changed("DELETE FROM shop.made WHERE id = 15"), 1);
  const age = async (id: string) => (await run(handle, `SELECT age FROM shop.dog WHERE id = '${id}'`)).rows[0]?.age;
  equal(await changed("UPDATE shop.dog SET age = 7 WHERE age <= 1"), 1);
  equal([await age("1"), await age("2"), await age("3")], [3, 7, 2]);
  equal(await changed("UPDATE shop.dog SET age = 1 WHERE age > 5"), 1);
});

await check("a row is told from one whose key is the same number as a text", async () => {
  const changed = async (text: string) => (await run(handle, text)).changed;
  const rows = async () => (await run(handle, "SELECT id, a FROM shop.made WHERE b = 'pair'")).rows;
  equal(await changed("INSERT INTO shop.made (id, a, b) VALUES (21, 7, 'pair'), ('21', -7, 'pair')"), 2);
  for (const text of [
    "DELETE FROM shop.made WHERE a = -7",
    "UPDATE shop.made SET a = -8 WHERE a = 7",
    "DELETE FROM shop.made WHERE id = 21 AND a = -7",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one text after the other.
    equal([text, (await refusal(run(handle, text))).endsWith(NOTHING_SENT)], [text, true]);
  }
  equal((await rows()).length, 2);
  const every = await run(handle, "UPDATE shop.made SET c = 1");
  equal(every.warnings, [MAY_LEAVE_OUT]);
  equal((await run(handle, "SELECT * FROM shop.made ORDER BY id")).rows.length, Number(every.changed) + 1);
  equal(await changed("UPDATE shop.made SET a = -8 WHERE id = 21"), 1);
  equal(await changed("DELETE FROM shop.made WHERE id = '21'"), 1);
  equal(await rows(), [{ id: 21, a: -8 }]);
  equal(await changed("DELETE FROM shop.made WHERE id = 21"), 1);
});

await check("a very small number is written as it is, or not at all", async () => {
  equal((await run(handle, "INSERT INTO shop.made (id, a) VALUES (31, 5)")).changed, 1);
  const said = await run(handle, "UPDATE shop.made SET a = -0.0000001 WHERE id = 31").then(
    () => "sent",
    ({ message }: Error) => message,
  );
  if (said !== "sent" && !said.endsWith(NOTHING_SENT)) throw new Error(said);
  equal((await run(handle, "SELECT a FROM shop.made WHERE id = 31")).rows, [{ a: said === "sent" ? -1e-7 : 5 }]);
  equal((await run(handle, "DELETE FROM shop.made WHERE id = 31")).changed, 1);
});

await check("a SELECT says what it cannot show, and takes a type with a length", async () => {
  const warned = async (text: string) => (await run(handle, text)).warnings;
  equal(await warned("SELECT id, nosuch FROM shop.dog WHERE id = '1'"), [
    "No row here holds nosuch. Harper compares names by case, and leaves out an attribute that a row does not have.",
  ]);
  equal((await warned("SELECT id FROM shop.dog LIMIT 2 OFFSET 10")).length > 0, true);
  equal((await run(handle, "SELECT CAST(5 AS VARCHAR(10)) AS a, CAST('1.239' AS DECIMAL(10, 2)) AS b")).rows, [
    { a: "5", b: 1.24 },
  ]);
  equal(
    await refusal(run(handle, "INSERT INTO shop.typed (id, i) VALUES ('new', 'x')")).then((said) =>
      said.includes("may have"),
    ),
    false,
  );
});

await check("the opposite of a condition, as the refusals write it, answers the other rows", async () => {
  const ids = async (condition: string) =>
    (await run(handle, `SELECT id FROM shop.dog WHERE ${condition} ORDER BY id`)).rows.map(({ id }) => id);
  const all = await ids("age IS NOT NULL");
  const of = async (condition: string, opposite: string) => {
    const [some, others] = [await ids(condition), await ids(opposite)];
    equal([condition, [...some, ...others].toSorted()], [condition, all]);
    equal([condition, some.length > 0 && others.length > 0], [condition, true]);
  };
  const [first] = (await run(handle, "SELECT age FROM shop.dog WHERE id = '1'")).rows;
  await of(`age = ${first?.age}`, `age <> ${first?.age}`);
  await of("name = 'Rex'", "name <> 'Rex'");
  await of(`age BETWEEN ${first?.age} AND ${first?.age}`, `age NOT BETWEEN ${first?.age} AND ${first?.age}`);
  await of("name IN ('Rex', 'x')", "name NOT IN ('Rex', 'x')");
});

await check("a condition with a CASE or an IF is written with AND and OR, and an ELSE as an IF", async () => {
  const of = async (text: string) => (await run(handle, `SELECT ${text}`)).rows.map((row) => Object.values(row)[0]);
  const spelled = await of("id FROM shop.dog WHERE (age > 1 AND name = 'Rex') OR age <= 1 ORDER BY id");
  equal(spelled, ["1", "2"]);
  const [WITH_CASE, WITH_IF] = ["CASE WHEN age > 1 THEN name END = 'Rex'", "IF(age > 1, name, 'Rex') = 'Rex'"];
  const AND_OR = "Write the condition with AND and OR";
  equal((await refusal(of(`id FROM shop.dog WHERE ${WITH_CASE}`))).includes(AND_OR), true);
  const conditional = of(`id FROM shop.dog WHERE ${WITH_IF} ORDER BY id`);
  if (isBefore54) equal((await refusal(conditional)).includes(AND_OR), true);
  else equal(await conditional, spelled);
  const other = await refusal(of("CASE WHEN age > 1 THEN 1 ELSE 0 END AS n FROM shop.dog ORDER BY id"));
  equal(other.includes("Write IF(condition, value, other value)"), true);
  equal(await of("IF(age > 1, 1, 0) AS n FROM shop.dog ORDER BY id"), [1, 0, 1]);
});

await check("a SELECT that reads backwards by the key is written as its refusal says", async () => {
  const ids = async (condition: string, order: string) =>
    (await run(handle, `SELECT id FROM shop.made WHERE ${condition} ORDER BY ${order}`)).rows.map(({ id }) => id);
  equal(await ids("id < 99", "id"), [1, 2, 4]);
  for (const [condition, meant] of [
    ["id < 2", [1]],
    ["id >= 2", [4, 2]],
    ["id > 1 AND id <= 4", [4, 2]],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one condition after the other.
    const said = await refusal(ids(condition, "id DESC"));
    equal([condition, said.includes("Write ORDER BY id DESC, id DESC,")], [condition, true]);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    equal([condition, await ids(condition, "id DESC, id DESC")], [condition, meant]);
  }
  equal(await ids("id <= 2", "id DESC"), [2, 1]);
  equal(await ids("id > 1", "id DESC"), [4, 2]);
  equal((await run(handle, "SELECT id FROM shop.dog WHERE age < 100 ORDER BY age DESC")).rows.length, 3);
});

await check("the tree: odd names, an empty database, a table with a type and one without", async () => {
  const { containers } = await tree({ action: "containers" });
  equal(
    containers.map(({ name }: Loose) => name).filter((name: string) => name !== "data"),
    ["empty", "my data", "shop"],
  );
  const names = async (database: string) =>
    (await tree({ action: "list", container: [database], kind: "table" })).objects.map(({ path }: Loose) => path);
  equal(await names("empty"), []);
  equal(await names("my data"), [["my data", "a.b c"]]);
  equal((await tree({ action: "count", container: ["shop"] })).counts, { table: { count: 4 } });
  const columns = async (path: string[]) =>
    (await tree({ action: "describe", path, kind: "table" })).detail.columns
      .filter(({ name }: Loose) => !name.startsWith("__"))
      .map(({ name, type, isPrimary }: Loose) => `${name} ${type}${isPrimary ? " key" : ""}`);
  equal(await columns(["shop", "dog"]), ["id ID key", "name String", "age Int"]);
  equal((await columns(["shop", "item"])).toSorted(), [
    ...["a.b any", "id any key", "name any", "odd name any", "on any", "price any", "tags any"],
  ]);
  equal((await columns(["my data", "a.b c"])).toSorted(), ["o k any", "the key any key"]);
  const { details } = await tree({ action: "describeMany", container: ["shop"], kind: "table" });
  equal(details.length, 4);
  equal(
    await refusal(tree({ action: "describe", path: ["shop", "gone"], kind: "table" })),
    "Table 'shop.gone' does not exist.",
  );
  const { parts } = await impl.objects.source(handle, { path: ["shop", "dog"], kind: "table" }, context());
  equal(JSON.parse(parts[0].text).primary_key, "id");
});

await check("the texts Studio writes are answered", async () => {
  const key = "SELECT * FROM `my data`.`a.b c`";
  equal((await run(handle, key)).rows.length, 1);
  equal((await run(handle, `${key} ORDER BY \`the key\` LIMIT 51`)).rows.length, 1);
  equal((await run(handle, "SELECT COUNT(*) FROM `shop`.`item`")).rows.length, 1);
  equal((await run(handle, "UPDATE `shop`.`item` SET `name` = 'it''s' WHERE `id` = 1")).changed, 1);
  equal((await run(handle, "SELECT `name`, `on` FROM `shop`.`item` WHERE `id` = 1")).rows, [
    { name: "it's", on: true },
  ]);
  // The older engine fails on this table once a LIMIT stands behind it; the order by the key goes round it.
  equal((await run(handle, "SELECT * FROM `shop`.`item`", { page: { offset: 0, limit: 2 } })).rows.length, 2);
});

await check("the pages of a table and of a condition hold each row once, and none behind the last", async () => {
  await seedMany(server);
  for (const [text, limit, rows] of [
    ["SELECT * FROM shop.many", 1_000, MANY],
    ["SELECT * FROM `shop`.`many`\n;", 1_700, MANY],
    ["SELECT key, s FROM shop.many WHERE `on` = 3 -- c", 300, 714],
    ["SELECT * FROM shop.many LIMIT 100", 30, 100],
    ["SELECT TOP 7 s FROM shop.many", 5, 7],
    ["SELECT `on`, COUNT(*) AS n FROM shop.many GROUP BY `on`", 5, 7],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one text after the other.
    const pages = await pagesOf(text, limit);
    const all = pages.flat();
    equal([text, all.length], [text, rows]);
    if (all[0]?.key !== undefined) equal(new Set(all.map((row) => row.key)).size, rows);
  }
  equal((await run(handle, "SELECT * FROM shop.many", { page: { offset: MANY + 5, limit: 10 } })).rows, []);
  equal((await run(handle, "SELECT * FROM shop.many", { page: { offset: 0, limit: 0 } })).rows, []);
  const first = await run(handle, "SELECT * FROM shop.many", { page: { offset: 4, limit: 2 } });
  equal(
    first.rows.map(({ key }) => key),
    [4, 5],
  );
});

await check("distinct rows and an order by a name are right on every page of a larger table", async () => {
  const of = async (text: string, limit: number) =>
    (await pagesOf(text, limit)).flat().map((row) => Object.values(row)[0]);
  equal(await of("SELECT DISTINCT `on` FROM shop.many ORDER BY `on`", 5), [0, 1, 2, 3, 4, 5, 6]);
  equal((await of("SELECT DISTINCT `on` FROM shop.many", 3)).toSorted(), [0, 1, 2, 3, 4, 5, 6]);
  const down = Array.from({ length: MANY }, (_, at) => MANY - 1 - at);
  equal(await of("SELECT `key` AS k FROM shop.many ORDER BY k DESC", 1_700), down);
  equal(await of("SELECT `key` AS k FROM shop.many ORDER BY k DESC LIMIT 7 OFFSET 3", 5), down.slice(3, 10));
  equal(await of("SELECT ABS(`key`) FROM shop.many ORDER BY ABS(`key`) DESC LIMIT 7", 5), down.slice(0, 7));
  equal(await of("SELECT `key` AS `KEY` FROM shop.many ORDER BY `KEY` DESC LIMIT 7", 5), down.slice(0, 7));
  equal(await of("SELECT `key`, UPPER(s) AS u FROM shop.many ORDER BY `key` DESC LIMIT 7", 5), down.slice(0, 7));
});

await check("an order by one of several expressions is refused, and right as the refusal writes it", async () => {
  const [turned, length] = ["`key` * -1 AS turned", "LENGTH(s) AS length"];
  const select = (list: string, order: string) =>
    run(handle, `SELECT ${list} FROM shop.many ORDER BY ${order}`, { page: { offset: 0, limit: 5 } });
  for (const [list, order] of [
    [`${length}, ${turned}`, "`key` * -1"],
    [`${turned}, ${length}`, "`key` * -1, LENGTH(s) DESC"],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one order after the other.
    const said = await refusal(select(list, order));
    equal([order, said.includes("Write the one to order by in front of the others.")], [order, true]);
  }
  const lowest = [1, 2, 3, 4, 5].map((back) => back - MANY);
  const first = async (order: string) =>
    (await select(`${turned}, ${length}`, order)).rows.map((row) => (row as Loose).turned);
  equal(await first("`key` * -1"), lowest);
  equal(await first("`key` * -1, LENGTH(s) DESC, 2 DESC"), lowest);
  equal((await refusal(select("`key` AS k", "ABS(k)"))).includes("ORDER BY UPPER(dog.name)"), true);
});

await check("a column that Harper leaves out for another of its name is said", async () => {
  const saysSo = async (list: string) =>
    (await run(handle, `SELECT ${list} FROM shop.many WHERE \`key\` < 9`)).warnings.some((warning) =>
      warning.startsWith("The answer has fewer columns than the SELECT names."),
    );
  equal([await saysSo("UPPER(s), LENGTH(s)"), await saysSo("UPPER(s) AS u, LENGTH(s) AS l")], [true, false]);
});

await check("an order that Harper loses behind a WHERE is refused, and right as the refusal writes it", async () => {
  const of = async (list: string, order: string) =>
    (await run(handle, `SELECT ${list} FROM shop.many WHERE \`key\` < 9 ${order}`)).rows.map((row) =>
      Object.values(row),
    );
  const LOST = ["ORDER BY dog.name", "ORDER BY UPPER(name), and put it in front"];
  for (const [list, order] of [
    ["`key` AS k", "ORDER BY k DESC"],
    ["ABS(`key`) AS k", "ORDER BY 1 DESC"],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one order after the other.
    const said = await refusal(of(list, order));
    equal([order, LOST.every((spelling) => said.includes(spelling))], [order, true]);
  }
  const down = [8, 7, 6, 5, 4, 3, 2, 1, 0].map((key) => [key]);
  equal(await of("`key` AS k", "ORDER BY many.`key` DESC, 1"), down);
  equal(await of("ABS(`key`) AS k", "ORDER BY ABS(`key`) DESC, 1"), down);
  equal(await of("ABS(`key`) AS k", "ORDER BY ABS(`key`) DESC"), down);
  const groups = (order: string) => of("`on`, MAX(`key`) AS n", `GROUP BY \`on\` ORDER BY ${order} DESC LIMIT 2`);
  equal((await refusal(groups("n"))).includes("ORDER BY COUNT(*) DESC"), true);
  const best = [
    [1, 8],
    [0, 7],
  ];
  equal(await groups("MAX(`key`)"), best);
});

await check("an order by an aggregate that the list lacks is refused, and right as the refusal writes it", async () => {
  const groups = async (list: string, order: string) =>
    (await run(handle, `SELECT ${list} FROM shop.many GROUP BY \`on\` ORDER BY ${order} DESC LIMIT 2`)).rows.map(
      (row) => [row.on, Object.values(row).at(-1)],
    );
  for (const list of ["`on`, COUNT(*)", "`on`, SUM(`key` * 2) AS s"]) {
    // oxlint-disable-next-line no-await-in-loop -- one list after the other.
    const said = await refusal(groups(list, "MAX(`key`)"));
    equal([list, said.includes("Put the aggregate into the list and order by it alone")], [list, true]);
  }
  const best = [MANY - 1, MANY - 2].map((key) => [key % 7, key]);
  equal(await groups("`on`, COUNT(*), MAX(`key`)", "MAX(`key`)"), best);
  equal(await groups("`on`, SUM(`key` * 2) AS s, MAX(`key`) AS n", "MAX(`key`)"), best);
  equal((await refusal(groups("`on`, MAX(`key`) AS n", "MAX(`key`)"))).includes("ORDER BY n."), true);
  equal(await groups("`on`, MAX(`key`) AS n", "n"), best);
  equal((await refusal(groups("COUNT(`on`) AS n, `on`", "`on`"))).includes("Put the column in front of them"), true);
  equal(
    (await groups("`on`, COUNT(`on`) AS n", "`on`")).map(([key]) => key),
    [6, 5],
  );
  equal((await refusal(run(handle, "SELECT 1 FROM shop.many"))).includes("Write a column of the table"), true);
});

await check("a join takes each column with its table, and answers it from that one", async () => {
  const of = async (column: string) =>
    (
      await run(
        handle,
        `SELECT d.name, ${column} FROM shop.dog AS d JOIN shop.item AS i ON d.age = i.id ORDER BY ${column}`,
      )
    ).rows.map((row) => Object.values(row));
  equal((await refusal(of("price"))).includes("Write the table in front of each column"), true);
  equal(await of("i.price"), [
    ["Ada", 1.5],
    ["Bo", 2],
  ]);
});

await check("both sides of a table that is joined with itself are kept apart", async () => {
  const count = async (where: string) =>
    (
      await run(
        handle,
        `SELECT COUNT(*) AS n FROM shop.many AS a JOIN shop.many AS b ON a.\`on\` = b.\`key\` WHERE ${where}`,
      )
    ).rows.map((row) => (row as Loose).n);
  const all = Array.from({ length: MANY }, (_, key) => key).filter((key) => key > 9);
  equal(await count("a.`key` + 0 > 9"), [all.length]);
  const direct = count("a.`key` > 9");
  if (isBefore54) equal((await refusal(direct)).includes("a table is joined with itself"), true);
  else equal(await direct, [all.length]);
});

await check("a total is worked out from every row, and one without a value is said", async () => {
  const of = (text: string) => run(handle, `SELECT ${text}`, { page: { offset: 0, limit: 5 } });
  const one = async (text: string) => Object.values((await of(text)).rows[0] as Loose).at(-1);
  for (const bound of ["", " LIMIT 7"]) {
    // oxlint-disable-next-line no-await-in-loop -- one bound after the other.
    equal([bound, await one(`MAX(\`key\`) - MIN(\`key\`) AS span FROM shop.many${bound}`)], [bound, MANY - 1]);
    // oxlint-disable-next-line no-await-in-loop -- one bound after the other.
    equal([bound, await one(`ROUND(AVG(\`key\`), 1) AS mid FROM shop.many${bound}`)], [bound, (MANY - 1) / 2]);
  }
  const saysSo = ({ warnings }: { warnings: readonly string[] }) =>
    warnings.some((warning) => warning.startsWith("Harper can leave a MIN or a MAX of a text"));
  equal(saysSo(await of("MIN(s) AS low FROM shop.many")), true);
  const low = await of("MIN(s) AS low FROM shop.many WHERE `key` >= 0");
  equal([saysSo(low), (low.rows[0] as Loose).low], [false, "Odd"]);
  equal((await refusal(of("COUNT(1) AS n FROM shop.many"))).includes("COUNT(*) for COUNT(1)"), true);
  const groups = "`on`, COUNT(*) AS n FROM shop.many";
  equal((await refusal(of(`${groups} GROUP BY \`on\` HAVING MIN(s) = 'Odd'`))).includes("WHERE id > 0"), true);
  equal((await of(`${groups} WHERE \`key\` >= 0 GROUP BY \`on\` HAVING MIN(s) = 'Odd'`)).rows.length > 0, true);
  equal((await refusal(of("name, DATEDIFF(day, name, name) AS d FROM shop.dog"))).includes("Write DATE_DIFF("), true);
  equal(await one("name, DATE_DIFF('2024-02-01', '2024-01-01', 'day') AS d FROM shop.dog"), 31);
});

await check("a HAVING and an ON take what was compared, and a result names what was not", async () => {
  const of = (text: string) => run(handle, `SELECT ${text}`);
  const groups = "`on`, COUNT(*) AS n FROM shop.many GROUP BY `on` HAVING";
  const kept = (await of(`${groups} COUNT(*) > 1 AND (\`on\` = 3 OR SUM(\`key\`) < 0)`)).rows;
  equal(
    kept.map((row) => (row as Loose).on),
    [3],
  );
  equal((await refusal(of(`${groups} \`on\` + 1 = 4`))).startsWith("A HAVING takes"), true);
  const sides = "a.`key` AS k, a.`on` AS o, b.`key` AS found FROM shop.many AS a LEFT JOIN shop.many AS b ON";
  const { rows } = await of(`${sides} a.\`on\` = b.\`key\` AND b.\`key\` IN (1, 2) WHERE a.\`key\` + 0 < 9`);
  equal(rows.length, 9);
  for (const { o, found } of rows as Loose[]) equal(found ?? null, o === 1 || o === 2 ? o : null);
  equal((await refusal(of(`${sides} a.\`on\` = b.\`key\` AND b.s IS NOT NULL`))).startsWith("An ON takes"), true);
  const crossed = "d.name FROM shop.dog AS d CROSS JOIN shop.item AS i";
  equal((await refusal(of(crossed))).includes("a comma for the CROSS JOIN"), true);
  const { warnings } = await of("SECOND('2024-01-01') AS m FROM shop.many WHERE `key` < 9 AND s REGEXP 'O'");
  equal(
    warnings.includes(
      "The answer of SECOND and REGEXP was not compared with another database. Check it against rows you know.",
    ),
    true,
  );
});

/** The bytes a relay in front of the server was handed while `work` ran. */
async function reached(policy: object, work: (own: Loose) => Promise<void>): Promise<number> {
  const between = await relay(stack.port, 0);
  const own = await open(between.port, signIn(), { policy });
  await run(own, "SELECT 1");
  const before = between.received;
  await work(own);
  const after = between.received;
  await close(own);
  between.close();
  return after - before;
}

/** Texts that stand for each rule of the gate. */
const REFUSED = [
  ...["", "; -- nothing", "SELECT", "SELECT 1; DELETE FROM shop.dog", "SELECT 1\0", "\ufeffSELECT 1"],
  ...["CREATE TABLE a (id INT)", "DROP TABLE shop.dog", "SHOW TABLES", "WITH a AS (SELECT 1) SELECT 1"],
  ...["SELECT * FROM shop.dog UNION SELECT 1", "SELECT * INTO shop.made FROM shop.dog", "SELECT nosuch(1)"],
  ...[
    "SELECT * FROM shop.dog WHERE a = (SELECT 1)",
    "SELECT 'a",
    "SELECT [a] FROM shop.dog",
    "SELECT 9007199254740993",
  ],
  ...["SELECT * FROM shop.dog LIMIT 0", "SELECT * FROM 'a'", "SELECT 1 # 2", "SELECT ? FROM shop.dog"],
  ...["UPDATE shop.dog SET name = 'x' WHERE age <> 3", "DELETE FROM shop.dog WHERE a = 1 OR id = 2"],
  ...["UPDATE shop.dog SET age = 1,5 WHERE id = '1'", "UPDATE shop.dog SET name = `KEY`", "DELETE FROM shop.KEY"],
  ...["DELETE FROM shop.dog WHERE NOT(age IS NOT NULL)", "DELETE FROM shop.dog WHERE age>1 AND id='1'"],
  ...["DELETE FROM shop.item WHERE True = TRUE AND id = 1", "DELETE FROM shop.item WHERE current_date = 'x'"],
  ...["DELETE FROM shop.dog WHERE age IN (1, 1)", "DELETE FROM shop.dog WHERE id = '1' AND id = '2'"],
  ...["DELETE FROM shop.dog WHERE CONVERT(5) = 5 AND id = '1'", "SELECT name LEFT JOIN shop.dog WHERE age = 1"],
  ...["SELECT name FROM shop.dog WHERE name GLOB LIMIT 5", "SELECT name FROM shop.dog WHERE 1 < age"],
  ...["SELECT id FROM shop.dog WHERE NOT age BETWEEN 1 AND 2", "SELECT id FROM shop.dog WHERE NOT age IN (1, 2)"],
  ...["SELECT id FROM shop.dog WHERE NOT ABS(age) IN (1, 2)", "SELECT id FROM shop.dog WHERE NOT age NOT IN (1, 2)"],
  ...["SELECT id FROM shop.item WHERE name <> '5'", `SELECT ${"1".repeat(40_000)}a`],
  ...["INSERT INTO shop.made VALUES (1)", "INSERT INTO shop.made SET a = 1", "DELETE FROM shop.dog last WHERE id = 1"],
] as const;

await check("what is refused reaches no server", async () => {
  const sent = await reached({}, async (own) => {
    for (const text of REFUSED) {
      // oxlint-disable-next-line no-await-in-loop -- one text after the other.
      const said = await refusal(run(own, text));
      if (!said.endsWith(NOTHING_SENT)) throw new Error(`${text}: ${said}`);
    }
  });
  equal(sent, 0);
  return `${REFUSED.length} texts`;
});

const WRITES = [
  "INSERT INTO shop.dog (id, name) VALUES ('9', 'x')",
  "UPDATE shop.dog SET name = 'x'",
  "DELETE FROM shop.dog",
];

await check("a read-only connection sends no write, and the server holds a super user to it", async () => {
  const sent = await reached({ refuseWrites: true }, async (own) => {
    for (const text of [...WRITES, "SELECT * FROM dog", "SELECT * FROM system.hdb_info"]) {
      // oxlint-disable-next-line no-await-in-loop -- one text after the other.
      equal([text, (await refusal(run(own, text))).endsWith(NOTHING_SENT)], [text, true]);
    }
  });
  equal(sent, 0);
  equal((await run(reader, "SELECT name FROM shop.dog ORDER BY id")).rows.length, 3);
  equal((await run(reader, "SELECT d.name FROM shop.dog AS d JOIN shop.item AS i ON d.age = i.id")).rows.length, 2);
  equal((await run(reader, "SELECT * FROM shop.many", { page: { offset: 10, limit: 2 } })).rows.length, 2);
  equal(await cautionsOf(reader), []);
  // The same request with a write in it, which this package never sends, is refused by the server.
  const right = { read: true, insert: false, update: false, delete: false, attribute_permissions: [] };
  const permission = { super_user: false, operations: ["sql"], shop: { tables: { dog: right } } };
  for (const sql of WRITES) {
    // oxlint-disable-next-line no-await-in-loop -- one text after the other.
    const { status } = await server.ask(
      JSON.stringify({ operation: "sql", sql, impersonate: { role: { permission } } }),
    );
    equal([sql, status], [sql, 403]);
  }
  equal(await countOf("shop.dog"), 3);
});

await check("each role sees its own tables, and is told what it lacks", async () => {
  const [reads, narrow, listed, writer] = [
    await opened("reader", { readOnly: true }),
    await opened("narrow"),
    await opened("listed", { readOnly: true }),
    await opened("writer", { readOnly: true }),
  ];
  equal(
    (await tree({ action: "list", container: ["shop"], kind: "table" }, reads)).objects.map(({ name }: Loose) => name),
    ["dog", "item"],
  );
  equal(await cautionsOf(reads), []);
  equal((await run(reads, "SELECT * FROM shop.dog", { page: { offset: 0, limit: 2 } })).rows.length, 2);
  equal(await refusal(run(reads, "SELECT * FROM shop.typed")), `Table 'shop.typed' does not exist. ${NOT_SEEN}`);
  equal((await impl.monitoring.panel(reads, { panel: "overview" }, context())).overview.uptime, "N/A");
  const own = await opened("reader");
  equal(
    await refusal(run(own, "INSERT INTO shop.dog (id, name) VALUES ('9', 'x')")),
    "The role of this user lacks insert on shop.dog.",
  );
  await close(own);
  const shown = await run(narrow, "SELECT * FROM shop.dog");
  equal(
    shown.rows.every((row) => row.age === undefined || row.age === null),
    true,
  );
  // A role with a list of operations may lack everything the package asks beside the statement.
  equal((await impl.health(listed, context())).description, "Harper unknown");
  equal((await run(listed, "SELECT * FROM shop.dog", { page: { offset: 0, limit: 2 } })).rows.length, 2);
  equal(await cautionsOf(listed), ["version-not-tested", "role-unknown", "tables-unknown"]);
  equal(await cautionsOf(writer), ["role-may-write"]);
  equal((await refusal(run(writer, "DELETE FROM shop.item"))).endsWith(NOTHING_SENT), true);
  for (const each of [reads, narrow, listed, writer]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other.
    await close(each);
  }
});

const GOES_ON = "Harper cannot stop a statement, so the server may still work on it.";

/** Runs `statement` and stops it `after` ms, by a cancel, by the call's signal or by both, in the order given. */
async function stopped(own: Loose, statement: string, after: number, order: readonly ("cancel" | "abort")[]) {
  const [controller, runId] = [new AbortController(), `run-${statement}-${after}-${order.join()}`];
  const ended = run(own, statement, { runId, signal: controller.signal }).then(
    ({ warnings }) => warnings[0] ?? "answered",
    ({ message }: Error) => message,
  );
  await pause(after);
  let cancelled: boolean | undefined;
  for (const one of order) {
    if (one === "abort") controller.abort();
    else void impl.console.cancel(own, { runId }, context()).then((told: Loose) => (cancelled = told.cancelled));
  }
  const said = await ended;
  await pause(0);
  return { said, cancelled };
}

const ORDERS = [["cancel"], ["abort", "cancel"], ["cancel", "abort"], ["abort"]] as const;

await check("a stop in each order, 20 ms away: a read ends, and what became of a write is told", async () => {
  await server.op("create_table", { database: "shop", table: "stops", primary_key: "id" });
  const between = await relay(stack.port, 20);
  const own = await open(between.port, signIn());
  const told: Record<string, number> = {};
  const count = (what: string): void => void (told[what] = (told[what] ?? 0) + 1);
  for (const order of ORDERS) {
    for (let at = 0; at < 12; at += 1) {
      const key = `${order.join()}-${at}`;
      // oxlint-disable-next-line no-await-in-loop -- one run after the other.
      const read = await stopped(own, `SELECT '${key}' AS k`, at * 6, order);
      count(`read ${read.said}`);
      if (read.cancelled !== undefined) equal(read.cancelled, read.said === `The statement was cancelled. ${GOES_ON}`);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const write = await stopped(own, `INSERT INTO shop.stops (id) VALUES ('${key}')`, at * 6, order);
      count(`write ${write.said}`);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const there = (await server.sql(`SELECT id FROM shop.stops WHERE id = '${key}'`)).length === 1;
      const never = write.said === "The statement was cancelled before it was sent. Nothing was run.";
      equal([key, there], [key, !never]);
      if (write.cancelled !== undefined) equal(write.cancelled, never);
    }
  }
  await close(own);
  between.close();
  return JSON.stringify(told);
});

await check("a write whose connection is cut is told as open, and it was carried out", async () => {
  const between = await relay(stack.port, 20);
  const own = await open(between.port, signIn());
  await run(own, "INSERT INTO shop.stops (id) VALUES ('before')");
  const ended = refusal(run(own, "INSERT INTO shop.stops (id) VALUES ('cut')"));
  await pause(30);
  between.cut();
  equal((await ended).endsWith("Harper may have carried it out. Look before you run it again."), true);
  await pause(300);
  equal((await server.sql("SELECT id FROM shop.stops WHERE id = 'cut'")).length, 1);
  await close(own);
  between.close();
});

await check("a read that takes longer than its time is not waited for", async () => {
  const slow = await open(stack.port, signIn(), { statementTimeoutMs: 15 });
  const started = performance.now();
  const text = "SELECT a.s, COUNT(*) AS n FROM shop.many AS a JOIN shop.many AS b ON a.`on` = b.`on` GROUP BY a.s";
  equal((await refusal(run(slow, text))).startsWith("The statement took longer than its time"), true);
  equal(performance.now() - started < 500, true);
  await close(slow);
});

await check("the panels tell the figures of the server", async () => {
  const { overview } = await impl.monitoring.panel(handle, { panel: "overview" }, context());
  equal([overview.version, overview.uptime === "N/A"], [version, false]);
  equal(
    overview.metrics.map(({ id }: Loose) => id),
    ["databases", "memory", "node"],
  );
  const { tables } = await impl.monitoring.panel(handle, { panel: "tables" }, context());
  const many = tables.find(({ tableName }: Loose) => tableName === "many");
  // A server that takes more than half a second to count the rows estimates them.
  equal([many.schemaName, many.rowCount > MANY / 2, many.rowCount < MANY * 2], ["shop", true, true]);
});

await close(handle);
await close(reader);
await check("no secret was told, and no failure was lost", async () => {
  const secrets = [password, btoa(`${ADMIN}:${password}`)];
  equal(
    secrets.some((secret) => seen.some((text) => text.includes(secret))),
    false,
  );
  equal(unhandled.map(String), []);
});
finish();
