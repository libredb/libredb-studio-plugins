/** One run of a statement: what is sent for it on each connection, its page, and what an answer of another form is. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { denied, type FakeServer, fakeServer, type Handler, notPermitted } from "../helpers/fake-server";
import { callContext, type Handle, openContext, refusalOf, run, served } from "../helpers/served";

const MAY_HAVE = "Harper may have carried it out. Look before you run it again.";
const NOT_HARPER = "The answer is not one of Harper's operations API. Check Host and Port.";
const provider = served();
let server: FakeServer;
let handle: Handle;
let reader: Handle;
beforeAll(async () => {
  server = await fakeServer();
  ({ handle } = await provider.open(openContext(server.port)));
  ({ handle: reader } = await provider.open(openContext(server.port, { policy: { refuseWrites: true } })));
});
beforeEach(() => {
  server.requests.length = 0;
  server.operations.clear();
});
afterAll(async () => {
  await Promise.all([handle, reader].map((each) => provider.close(each, callContext())));
  await server.close();
});

const rows = (count: number, from = 0) => Array.from({ length: count }, (_, at) => ({ id: from + at }));
const described = (key: unknown): Handler => ({ body: { name: "dog", primary_key: key, attributes: [] } });
/** Answers every statement so, and a table with the key `key`. */
function answering(body: unknown, key: Handler = described("id")): void {
  server.operations.set("sql", { body });
  server.operations.set("describe_table", key);
}
const asked = () => server.requests.map(({ operation, sql }) => sql ?? operation);
const page = (offset: number, limit: number) => ({ page: { offset, limit } });

describe("a page", () => {
  test("of a plain SELECT is ordered by the key, and holds none of the rows in front of it", async () => {
    answering(rows(7));
    const later = await run(provider, handle, "SELECT * FROM shop.dog", page(4, 3));
    expect(asked()).toEqual(["describe_table", "SELECT * FROM shop.dog ORDER BY `id` LIMIT 7"]);
    expect(later).toMatchObject({ rows: [[4], [5], [6]], pageApplied: true, changed: 3 });
  });

  test("behind the last row, or of none, is empty", async () => {
    answering(rows(2));
    expect((await run(provider, handle, "SELECT id FROM shop.dog", page(5, 5))).rows).toEqual([]);
    expect((await run(provider, handle, "SELECT id FROM shop.dog", page(0, 0))).rows).toEqual([]);
    expect(server.sent()).toEqual([
      "SELECT id FROM shop.dog ORDER BY `id` LIMIT 10",
      "SELECT id FROM shop.dog ORDER BY `id` LIMIT 1",
    ]);
  });

  test("of a text with a bound of its own is cut out of its rows", async () => {
    answering(rows(6));
    expect((await run(provider, handle, "SELECT * FROM shop.dog WHERE a = 1 LIMIT 6", page(4, 4))).rows).toEqual([
      ...[[4], [5]],
    ]);
    expect(asked()).toEqual(["SELECT * FROM shop.dog WHERE a = 1 LIMIT 6"]);
  });

  test("of a text with an OFFSET says what Harper answers behind the last row", async () => {
    answering(rows(3));
    const { warnings } = await run(provider, handle, "SELECT id FROM shop.dog LIMIT 5 OFFSET 10", page(0, 50));
    expect(warnings).toEqual([
      "Harper answers an OFFSET behind the last row with rows that are not of the result. Leave it out and use the pages.",
    ]);
    answering([{ offset: 1 }]);
    expect((await run(provider, handle, "SELECT `offset` FROM shop.dog", page(0, 50))).warnings).toEqual([]);
  });

  test("says that a column of the statement is not in the answer", async () => {
    const lost = "The answer has fewer columns than the SELECT names.";
    const isSaid = async (list: string, row: object) => {
      answering([row]);
      const { warnings } = await run(provider, handle, `SELECT ${list} FROM shop.dog`);
      return warnings.some((warning) => warning.startsWith(lost));
    };
    expect(await isSaid("UPPER(a), LENGTH(a), id", { expr: 3, id: 1 })).toBeTrue();
    expect(await isSaid("a, a", { a: 1 })).toBeTrue();
    expect(await isSaid("UPPER(a) AS u, LENGTH(a) AS l", { u: "A", l: 1 })).toBeFalse();
    expect(await isSaid("a, nosuch", { a: 1 })).toBeFalse();
    expect(await isSaid("*, a", { a: 1 })).toBeFalse();
    expect(await isSaid("t.*, a", { a: 1 })).toBeFalse();
  });

  test("says which column has the name beside a * of a join", async () => {
    const said = async (text: string, row: object) => {
      answering([row]);
      return (await run(provider, handle, `SELECT ${text}`)).warnings;
    };
    const join = "FROM shop.dog AS d JOIN shop.owner AS o ON d.owner = o.id";
    expect(await said(`d.*, o.name ${join}`, { name: "Ada", id: 1, name1: "Rex" })).toEqual([
      "Here name is the column that the SELECT names, and name1 is the one of the * with the same name. Give the first a name of its own with AS.",
    ]);
    expect(await said(`d.*, o.name ${join}`, { id: 1, name: "Rex", name_2: "Ada" })).toEqual([]);
    expect(await said(`d.name, o.name ${join}`, { name: "Rex", name1: "Ada" })).toEqual([]);
    expect(await said(`d.*, o.name, o.id AS name1 ${join}`, { name: "Rex", name_2: "Ada", name1: 1 })).toEqual([]);
    expect(await said("*, name FROM shop.dog", { name: "Rex", name1: "x" })).toEqual([]);
  });

  test("says that null can stand twice behind an outer join", async () => {
    const isSaid = async (text: string, row: object, offset = 0) => {
      answering([row]);
      const { warnings } = await run(provider, handle, `SELECT ${text}`, { page: { offset, limit: 10 } });
      return warnings.some((warning) => warning.startsWith("Harper can answer null twice"));
    };
    const join = "FROM shop.dog AS d LEFT JOIN shop.owner AS o ON d.owner = o.id";
    expect(await isSaid(`DISTINCT o.city ${join}`, { city: null })).toBeTrue();
    expect(await isSaid(`o.city, COUNT(*) AS n ${join} GROUP BY o.city`, { city: null, n: 2 })).toBeTrue();
    expect(await isSaid(`DISTINCT o.city ${join}`, { city: "Oslo" }, 10)).toBeTrue();
    expect(await isSaid(`o.city ${join} GROUP BY o.city LIMIT 3 OFFSET 2`, { city: "Oslo" })).toBeTrue();
    expect(await isSaid(`DISTINCT o.city ${join} LIMIT 3 OFFSET 2`, { city: "Oslo" })).toBeTrue();
    expect(await isSaid(`DISTINCT o.city ${join}`, { city: "Oslo" })).toBeFalse();
    expect(await isSaid(`o.city ${join}`, { city: null })).toBeFalse();
    expect(await isSaid(`DISTINCT o.city ${join.replace("LEFT ", "")}`, { city: null })).toBeFalse();
    // Each of the two for null can be left out, and the page then holds none.
    const groups = `o.city, COUNT(*) AS n ${join} GROUP BY o.city`;
    expect(await isSaid(`${groups} HAVING COUNT(*) > 9`, { city: "Oslo", n: 15 })).toBeTrue();
    expect(await isSaid(`${groups} ORDER BY n DESC LIMIT 1`, { city: "Oslo", n: 15 })).toBeTrue();
    expect(await isSaid(groups, { city: "Oslo", n: 15 })).toBeFalse();
    const filled = `COALESCE(o.city, '-') AS c, COUNT(*) AS n ${join} GROUP BY COALESCE(o.city, '-') HAVING COUNT(*) > 9`;
    expect(await isSaid(filled, { c: "-", n: 12 })).toBeFalse();
    // Null stays one of two only where each part has a value for it.
    for (const group of ["COALESCE(d.kind, '-'), o.city", "COALESCE(o.city, o.name)", "IFNULL(o.city, NULL)"]) {
      const text = `COUNT(*) AS n ${join} GROUP BY ${group} HAVING COUNT(*) > 9`;
      expect(await isSaid(text, { n: 12 })).toBeTrue();
    }
    const both = `COUNT(*) AS n ${join} GROUP BY COALESCE(d.kind, '-'), IFNULL(o.age, 0) HAVING COUNT(*) > 9`;
    expect(await isSaid(both, { n: 12 })).toBeFalse();
    expect(await isSaid(`${groups} HAVING COUNT(*) > 9`.replace("LEFT ", ""), { city: "Oslo", n: 15 })).toBeFalse();
  });

  test("says that an order by a name beside a * can be the one of a column", async () => {
    const isSaid = async (text: string) => {
      answering([{ id: 1, h: 2 }]);
      const { warnings } = await run(provider, handle, `SELECT ${text}`);
      return warnings.some((warning) => warning.startsWith("Harper can order by a column of the table"));
    };
    expect(await isSaid("n AS h, * FROM shop.dog ORDER BY h DESC")).toBeTrue();
    expect(await isSaid("n AS h, * FROM shop.dog ORDER BY n")).toBeFalse();
    expect(await isSaid("n AS h, id FROM shop.dog ORDER BY h")).toBeFalse();
  });

  test("says that a MIN or a MAX has no value", async () => {
    const lost = "Harper can leave a MIN or a MAX of a text";
    const isSaid = async (text: string, row: object) => {
      answering([row]);
      const { warnings } = await run(provider, handle, `SELECT ${text}`);
      return warnings.some((warning) => warning.startsWith(lost));
    };
    expect(await isSaid("MIN(s) AS low FROM shop.dog", {})).toBeTrue();
    expect(await isSaid("b, MAX(s) FROM shop.dog GROUP BY b", { b: 1 })).toBeTrue();
    expect(await isSaid("b, min(s) AS low FROM shop.dog GROUP BY b", { b: 1, low: null })).toBeTrue();
    expect(await isSaid("b, MIN(s) AS low FROM shop.dog GROUP BY b", { b: 1, low: "a" })).toBeFalse();
    expect(await isSaid("b, SUM(s) AS low FROM shop.dog GROUP BY b", { b: 1, low: null })).toBeFalse();
    expect(await isSaid("min, c FROM shop.dog", { min: 1, c: null })).toBeFalse();
    answering([]);
    expect(await isSaid("b, MIN(s) AS low FROM shop.dog WHERE id > 0 GROUP BY b", { b: 1, low: "a" })).toBeFalse();
  });

  test("says that a MIN or a MAX without a WHERE can pass over a 0", async () => {
    const said = async (text: string) => {
      answering([{ b: 1, low: 2 }]);
      const { warnings } = await run(provider, handle, `SELECT b, ${text}`);
      return warnings.some((warning) => warning.startsWith("Harper can pass over a 0"));
    };
    expect(await said("MIN(n) AS low FROM shop.dog GROUP BY b")).toBeTrue();
    expect(await said("COUNT(*) AS low FROM shop.dog GROUP BY b HAVING max(n) < 3")).toBeTrue();
    expect(await said("MIN(n) AS low FROM shop.dog WHERE id > 0 GROUP BY b")).toBeFalse();
    expect(await said("SUM(n) AS low FROM shop.dog GROUP BY b")).toBeFalse();
    // The condition on one key is not enough for every join.
    answering([{ low: 2 }]);
    const { warnings } = await run(provider, handle, "SELECT MIN(n) AS low FROM shop.dog");
    expect(warnings[0]).toContain("where the ON names the key of each joined table or a column of it with an index");
    // A column of that name is no WHERE.
    expect(await said("MIN(y.where) AS low FROM shop.dog AS y GROUP BY b")).toBeTrue();
  });

  test("asks for the key before it says that of a MIN or a MAX, since a key holds no null", async () => {
    const said = async (text: string, key = described("id")) => {
      server.requests.length = 0;
      answering([{ low: 2 }], key);
      const { warnings } = await run(provider, handle, `SELECT ${text}`);
      return [asked().length, warnings.some((warning) => warning.startsWith("Harper can pass over a 0"))];
    };
    expect(await said("MIN(id) AS low FROM shop.dog")).toEqual([2, false]);
    expect(await said("MAX(`dog`.`id`) AS low, MIN(id) FROM shop.dog HAVING MIN(id) < 3")).toEqual([2, false]);
    expect(await said("MIN(n) AS low FROM shop.dog")).toEqual([2, true]);
    expect(await said("MIN(id) AS low FROM shop.dog", described("name"))).toEqual([2, true]);
    expect(await said("MIN(id) AS low FROM shop.dog", notPermitted("describe_table"))).toEqual([2, true]);
    // These read more than the key, or a table whose rows can have no partner.
    expect(await said("MIN(id) AS low, MAX(n) FROM shop.dog")).toEqual([1, true]);
    expect(await said("MIN(id + 1) AS low FROM shop.dog")).toEqual([1, true]);
    expect(await said("MIN(o.id) AS low FROM shop.dog AS d LEFT JOIN shop.owner AS o ON d.o = o.id")).toEqual([
      1,
      true,
    ]);
  });

  test("says it of a join too, but where Harper goes by an index to the rows of each table", async () => {
    const OWNER = [{ attribute: "id", is_primary_key: true }, { attribute: "town" }];
    const DOG = [...OWNER, { attribute: "owner_id" }, { attribute: "owner", indexed: true }];
    const said = async (from: string, where: string, isTold = true) => {
      server.operations.set("sql", { body: [{ low: 2 }] });
      server.operations.set("describe_table", ({ text }) =>
        isTold
          ? { body: { primary_key: "id", attributes: text.includes('"owner"') ? OWNER : DOG } }
          : (notPermitted("describe_table") as object),
      );
      const { warnings } = await run(provider, handle, `SELECT MIN(d.age) AS low FROM ${from} WHERE ${where}`);
      return warnings.some((warning) => warning.startsWith("Harper can pass over a 0"));
    };
    const [dogs, owners] = ["shop.dog AS d", "shop.owner AS o"];
    // By the ON to the joined table, and by the WHERE to the first.
    expect(await said(`${dogs} JOIN ${owners} ON d.owner_id = o.id`, "d.id > 0")).toBeFalse();
    expect(await said(`${dogs} LEFT JOIN ${owners} ON o.id = d.owner_id`, "d.id BETWEEN 1 AND 9")).toBeFalse();
    expect(await said(`${owners} LEFT JOIN ${dogs} ON o.id = d.owner`, "o.id > 0 AND d.town = 'Oslo'")).toBeFalse();
    // The ON names a key, but not the one of the joined table.
    expect(await said(`${owners} JOIN ${dogs} ON o.id = d.owner_id`, "o.id > 0")).toBeTrue();
    expect(
      await said(`${owners} JOIN ${dogs} ON o.id = d.owner_id JOIN shop.owner AS p ON p.id = d.id`, "o.id > 0"),
    ).toBeTrue();
    // By the WHERE to each table, which is not enough for a LEFT JOIN.
    expect(await said(`${owners} JOIN ${dogs} ON o.town = d.town`, "o.id > 0 AND d.id IN (1, 2)")).toBeFalse();
    expect(await said(`${owners}, ${dogs}`, "o.id > 0 AND d.owner = 3")).toBeFalse();
    expect(await said(`${owners} JOIN ${dogs} ON o.town = d.town`, "o.id > 0 AND d.town = 'Oslo'")).toBeTrue();
    expect(await said(`${owners} LEFT JOIN ${dogs} ON o.town = d.town`, "o.id > 0 AND d.id > 0")).toBeTrue();
    // By none of these.
    const without = [
      ...["d.id <> 0", "d.id > -5", "d.id + 0 > 0", "d.id > 0 OR d.age > 3", "NOT d.id = 1", "(d.id > 0)"],
      ...["d.id IS NOT NULL", "d.id > o.id"],
    ];
    const told = without.map((where) => said(`${dogs} JOIN ${owners} ON d.owner_id = o.id`, where));
    expect(await Promise.all(told)).toEqual(without.map(() => true));
    expect(await said(`${dogs} RIGHT JOIN ${owners} ON d.owner_id = o.id`, "d.id > 0")).toBeTrue();
    expect(await said(`${dogs} JOIN ${owners} ON d.owner_id = o.id`, "d.id > 0", false)).toBeTrue();
  });

  test("says that a HAVING by a MIN or a MAX of a text can leave out groups, also without a row", async () => {
    const said = async (having: string) => {
      answering([]);
      const text = `SELECT b, COUNT(*) AS n FROM shop.dog WHERE c > 1 GROUP BY b HAVING ${having}`;
      return (await run(provider, handle, text)).warnings.map((warning) => warning.slice(0, 33));
    };
    expect(await said("MAX(born) > '2024-06-01'")).toEqual(["Harper can leave out groups here,"]);
    expect(await said("MAX(age) > 3")).toEqual([]);
  });

  test("says once what was not compared with another database", async () => {
    answering([{ m: 1 }]);
    const said = async (text: string) => (await run(provider, handle, `SELECT ${text}`)).warnings;
    expect(await said("MODE(a) AS m FROM shop.dog WHERE b REGEXP 'x' AND MODE(c) = 1")).toEqual([
      "The answer of MODE and REGEXP was not compared with another database. Check it against rows you know.",
    ]);
    expect(await said("MODE(a) AS m, MAD(b), NOW() FROM shop.dog")).toContain(
      "The answer of MODE, MAD and NOW was not compared with another database. Check it against rows you know.",
    );
    expect(await said("MAX(a) AS m FROM shop.dog WHERE id > 0")).toEqual([]);
  });

  test("says which of the columns the statement names no row of it holds", async () => {
    answering([{ id: 1, b: 2 }]);
    const said = async (list: string) => (await run(provider, handle, `SELECT ${list} FROM shop.dog`)).warnings;
    const none = (names: string) => [
      `No row here holds ${names}. Harper compares names by case, and leaves out an attribute that a row does not have.`,
    ];
    expect(await said("id, nosuch, t.`B`, UPPER(id) AS up")).toEqual(none("nosuch, B, up"));
    expect(await said("DISTINCT id, NULL, b x, t.*")).toEqual([]);
    expect(await said("DISTINCT id, 5, b x, t.*")).toEqual([]);
    expect(await said("DISTINCT id, COALESCE(a, b), b x, t.*")).toEqual([]);
    expect(await said("DISTINCT id, TRUE, b x, t.*")).toEqual([]);
    expect(await said("a, c, d, e, f, g, h")).toEqual(none("a, c, d, e, f and 2 more"));
    answering([]);
    expect(await said("nosuch")).toEqual([]);
  });

  test("holds the columns of its own rows alone", async () => {
    answering([{ a: 1 }, { b: 2 }]);
    expect(await run(provider, handle, "SELECT * FROM shop.dog", page(1, 1))).toMatchObject({
      columns: ["b"],
      rows: [[2]],
    });
  });

  test("without limits asks for no key where there is no database, and else for the order alone", async () => {
    answering(rows(1));
    await run(provider, handle, "SELECT * FROM dog");
    await run(provider, handle, "SELECT * FROM shop.dog");
    expect(asked()).toEqual(["SELECT * FROM dog", "describe_table", "SELECT * FROM shop.dog ORDER BY `id`"]);
  });
});

describe("the key of a table", () => {
  test("that is refused, missing or no name to write leaves the statement as it is", async () => {
    for (const key of [
      denied([], ["Table 'shop.dog' does not exist"]),
      notPermitted("describe_table"),
      described(undefined),
      described(7),
      described("a`b"),
    ]) {
      answering(rows(1), key);
      server.requests.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      await run(provider, handle, "SELECT * FROM shop.dog", page(0, 5));
      expect(server.sent()).toEqual(["SELECT * FROM shop.dog LIMIT 5"]);
    }
  });

  test("that the server fails to say ends the run", async () => {
    answering(rows(1), { status: 500, body: { error: "no disk" } });
    expect(await refusalOf(run(provider, handle, "SELECT * FROM shop.dog"))).toEqual({
      kind: "database",
      message: "no disk.",
    });
    expect(server.sent()).toEqual([]);
  });
});

describe("a SELECT that is right without a LIMIT alone", () => {
  test("is cut here, first by its own bound and then to the page", async () => {
    answering(rows(20));
    const cut = async (bound: string, offset: number, limit: number) => {
      const { rows: shown, warnings } = await run(
        provider,
        handle,
        `SELECT DISTINCT id FROM shop.dog${bound}`,
        page(offset, limit),
      );
      expect(warnings).toEqual([]);
      return shown.map(([id]) => id);
    };
    expect(await cut("", 4, 3)).toEqual([4, 5, 6]);
    expect(await cut(" LIMIT 6 OFFSET 3", 0, 4)).toEqual([3, 4, 5, 6]);
    expect(await cut(" LIMIT 6 OFFSET 3", 4, 4)).toEqual([7, 8]);
    expect(await cut(" OFFSET 18", 0, 4)).toEqual([18, 19]);
    expect(await cut(" LIMIT 5 OFFSET 30", 0, 4)).toEqual([]);
    expect((await run(provider, handle, "SELECT DISTINCT id FROM shop.dog LIMIT 2")).rows).toEqual([[0], [1]]);
    expect(new Set(asked())).toEqual(new Set(["SELECT DISTINCT id FROM shop.dog"]));
  });

  test("says what to do where its answer is too large", async () => {
    server.operations.set("sql", { body: "x".repeat(33 * 1_048_576) });
    const { message } = await refusalOf(run(provider, handle, "SELECT id AS x FROM shop.dog ORDER BY x", page(0, 5)));
    expect(message).toStartWith("Harper answers this statement right without a LIMIT alone");
    expect(message).toContain("Narrow it with WHERE");
  });
});

test("an order by an aggregate that Harper answers with its bare error is said to go by the name", async () => {
  answering([]);
  server.operations.set("sql", {
    status: 500,
    body: { error: "There was a problem performing this search. Please check the logs and try again." },
  });
  const said = async (order: string) =>
    (
      await refusalOf(
        run(provider, handle, `SELECT breed, COUNT(*) AS n FROM shop.dog GROUP BY breed ORDER BY ${order}`),
      )
    ).message;
  expect(await said("breed, COUNT(*) DESC")).toContain("COUNT(*) AS n and ORDER BY n");
  expect(await said("n DESC")).not.toContain("ORDER BY n");
});

describe("an ORDER BY by an aggregate behind a WHERE", () => {
  const ordered = (condition: string, order = "n DESC", from = "shop.dog") =>
    `SELECT breed, COUNT(*) AS n FROM ${from} WHERE ${condition} GROUP BY breed ORDER BY ${order}`;
  const holding = (...attributes: object[]) => ({ body: { name: "dog", primary_key: "id", attributes } });
  const KEY = { attribute: "id", is_primary_key: true };
  const [AGE, SIZE] = [{ attribute: "age", indexed: true }, { attribute: "size" }];

  test("is refused where a column of the WHERE is the key or has an index", async () => {
    answering([{ breed: 1, n: 2 }], holding(KEY, AGE, SIZE));
    for (const text of [ordered("age > 1"), ordered("size = 1 AND ABS(id) > 1", "2"), ordered("dog.age > 1", "n")]) {
      server.requests.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- one statement after the other.
      const { kind, message } = await refusalOf(run(provider, handle, text));
      expect(kind).toBe("refused-before-send");
      expect(message).toContain("ORDER BY COUNT(*) DESC");
      expect(asked()).toEqual(["describe_table"]);
    }
    for (const text of [ordered("size > 1"), ordered("size > 1", "2 DESC LIMIT 5")]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await run(provider, handle, text)).warnings).toEqual([]);
    }
    server.requests.length = 0;
    await run(provider, handle, ordered("age > 1", "COUNT(*) DESC"));
    expect(asked()).toEqual([ordered("age > 1", "COUNT(*) DESC")]);
  });

  test("asks for each table of a join", async () => {
    server.operations.set("sql", { body: [{ breed: 1, n: 2 }] });
    server.operations.set("describe_table", ({ text }) => (text.includes('"cat"') ? holding(KEY, AGE) : holding(SIZE)));
    const join = "shop.dog AS d JOIN shop.cat AS c ON d.id = c.dog";
    const text = `SELECT d.breed, COUNT(*) AS n FROM ${join} WHERE c.age > 1 GROUP BY d.breed ORDER BY n`;
    const { message } = await refusalOf(run(provider, handle, text));
    expect(message).toContain("ORDER BY COUNT(*) DESC");
    expect(asked()).toEqual(["describe_table", "describe_table"]);
  });

  test("is sent with a notice where the server does not describe the table", async () => {
    for (const said of [notPermitted("describe_table"), { body: { name: "dog" } }]) {
      answering([{ breed: 1, n: 2 }], said);
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      const { warnings } = await run(provider, handle, ordered("age > 1"));
      expect(warnings).toEqual([expect.stringContaining("the rows may stand in another order")]);
    }
  });
});

describe("a SELECT that reads backwards by a column it bounds", () => {
  const UNREAD =
    "Harper does not say which column is the key of this table. If it is the one of the ORDER BY, the row of a bound may be missing here or be one too many: write the column twice, as in ORDER BY id DESC, id DESC.";
  const backwards = (condition: string, order = "id DESC", from = "shop.dog") =>
    `SELECT * FROM ${from} WHERE ${condition} ORDER BY ${order}`;

  test.each([
    [backwards("id < 3"), "id DESC, id DESC"],
    [backwards("a = 1 AND id >= 3", "id DESC LIMIT 5"), "id DESC, id DESC"],
    [backwards("id > 1 AND id <= 3"), "id DESC, id DESC"],
    [backwards("id > 1 AND NOT id > 3"), "id DESC, id DESC"],
    [backwards("(id) < 3", "(id) DESC"), "id DESC, id DESC"],
    [backwards("`id` < 3 OR a = 1", "`id` desc"), "`id` DESC, `id` DESC"],
    [backwards("id < 3", "d.id DESC", "shop.dog AS d"), "d.id DESC, d.id DESC"],
    ["SELECT id FROM dog WHERE dog.id < 3 ORDER BY `dog`.id DESC", "`dog`.id DESC, `dog`.id DESC"],
  ])("is refused where that is the key: %s", async (text, order) => {
    answering(rows(1));
    expect(await refusalOf(run(provider, handle, text))).toEqual({
      kind: "refused-before-send",
      message: `Harper puts the row of a bound on the wrong side of it where a SELECT reads backwards by the key. Write ORDER BY ${order}, which asks for the same rows in the same order. Nothing was sent.`,
      outcome: "not-sent",
    });
    expect(asked()).toEqual(["describe_table"]);
    answering(rows(1), described("other"));
    expect((await run(provider, handle, text)).warnings).toEqual([]);
    expect(server.sent()).toEqual([text]);
  });

  test("is sent with what to do where the server does not say the key", async () => {
    for (const key of [notPermitted("describe_table"), described(undefined)]) {
      answering(rows(1), key);
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      expect((await run(provider, handle, backwards("id < 3"))).warnings).toEqual([UNREAD]);
    }
    expect(server.sent()).toEqual([backwards("id < 3"), backwards("id < 3")]);
  });

  test("asks for the table of a statement without a database as Harper does", async () => {
    answering(rows(1), described("other"));
    await run(provider, handle, backwards("id < 3", "id DESC", "dog"));
    expect(JSON.parse(server.requests[0]?.text ?? "")).toEqual({
      operation: "describe_table",
      table: "dog",
      skip_record_count: true,
    });
  });

  test.each([
    backwards("id <= 3"),
    backwards("id > 3"),
    backwards("id > 3 AND a < 5"),
    backwards("id > 3 AND id NOT LIKE 'x' AND id NOT IN (4, 5)"),
    backwards("id BETWEEN 1 AND 3"),
    backwards("id = 3"),
    backwards("NOT id = 3"),
    backwards("NOT id > 3"),
    backwards("ABS(id) < 3"),
    backwards("id < 3", "id"),
    backwards("id < 3", "id ASC LIMIT 5"),
    backwards("id < 3", "a DESC"),
    backwards("id < 3", "a, id DESC"),
    backwards("id < 3", "id DESC, id DESC"),
    backwards("id < 3", "id DESC NULLS LAST, a"),
    backwards("id < 3", "ABS(id) DESC"),
    backwards("d.id < 3", "d.id DESC", "shop.dog AS d JOIN shop.cat AS c ON d.id = c.id"),
    "SELECT id, COUNT(*) AS n FROM shop.dog WHERE id < 3 GROUP BY id ORDER BY id DESC",
    "SELECT id FROM shop.dog WHERE id < 3",
    "SELECT id FROM shop.dog AS d ORDER BY id DESC",
  ])("asks for no description where Harper reads it as it is written: %s", async (text) => {
    answering(rows(1));
    await run(provider, handle, text);
    expect(asked()).toEqual([text]);
  });
});

describe("a read-only connection", () => {
  const RIGHT = { read: true, insert: false, update: false, delete: false, attribute_permissions: [] };

  test("of a super user runs each SELECT as a role that may only read its tables", async () => {
    answering(rows(1));
    await run(provider, reader, "SELECT * FROM shop.dog AS d JOIN shop.item AS i ON d.id = i.id");
    await run(provider, reader, "SELECT * FROM shop.dog", page(0, 5));
    await run(provider, reader, "SELECT 1");
    const lowered = server.requests.filter(({ sql }) => sql !== undefined);
    expect(lowered.map(({ impersonate }) => impersonate)).toEqual([
      ...[{ dog: RIGHT, item: RIGHT }, { dog: RIGHT }].map((tables) => ({
        role: { permission: { super_user: false, operations: ["sql"], shop: { tables } } },
      })),
      { role: { permission: { super_user: false, operations: ["sql"] } } },
    ]);
  });

  test("refuses a write and a table it cannot name, and sends nothing", async () => {
    for (const statement of [
      "INSERT INTO shop.dog (id) VALUES (1)",
      "UPDATE shop.dog SET a = 1",
      "DELETE FROM shop.dog",
      "SELECT * FROM dog",
      "SELECT * FROM system.hdb_info",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one text after the other.
      const { kind, message, outcome } = await refusalOf(run(provider, reader, statement));
      expect([kind, outcome]).toEqual(["refused-before-send", "not-sent"]);
      expect(message).toEndWith("Nothing was sent.");
    }
    expect(server.requests).toEqual([]);
  });

  test("of another user sends the SELECT as it is, and no write", async () => {
    const own = await provider.open(openContext(server.port, { policy: { refuseWrites: true } }));
    expect(own.handle).toBeDefined();
    server.operations.set("user_info", notPermitted("user_info"));
    const { handle: other } = await provider.open(openContext(server.port, { policy: { refuseWrites: true } }));
    answering(rows(1));
    server.requests.length = 0;
    await run(provider, other, "SELECT * FROM shop.dog WHERE a = 1");
    expect(server.requests.map(({ impersonate }) => impersonate)).toEqual([undefined]);
    expect((await refusalOf(run(provider, other, "DELETE FROM shop.dog"))).kind).toBe("refused-before-send");
    await Promise.all([own.handle, other].map((each) => provider.close(each, callContext())));
  });
});

describe("an answer of another form", () => {
  test("to a SELECT is no table, and never an empty one", async () => {
    for (const body of [{}, [1], [[1]], { message: "ok" }]) {
      answering(body);
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      expect(await refusalOf(run(provider, handle, "SELECT 1"))).toEqual({
        kind: "database",
        message: "Harper answered this SELECT in a form that is no table of rows.",
      });
    }
  });

  test("to a write leaves open what became of it", async () => {
    for (const body of [{}, [], { message: "ok" }, { inserted_hashes: [1] }, { deleted_hashes: 1 }]) {
      answering(body);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await refusalOf(run(provider, handle, "DELETE FROM shop.dog"))).toEqual({
        kind: "connection",
        message: `${NOT_HARPER} ${MAY_HAVE}`,
      });
    }
  });
});

describe("the rows a write left out are told", () => {
  test.each([
    ["INSERT INTO t (id) VALUES (1)", "inserted_hashes", 1, "1 row was left out: a row with its key exists."],
    [
      "INSERT INTO t (id) VALUES (1)",
      "inserted_hashes",
      1_200,
      "1,200 rows were left out: a row with their key exists.",
    ],
    ["UPDATE dev.t SET a = 1 WHERE id = 1", "update_hashes", 2, "2 rows were left out by the server."],
    ["DELETE FROM dev.t WHERE id = 1", "deleted_hashes", 1, "1 row was left out by the server."],
  ] as const)("%s %s %d", async (statement, member, skipped, told) => {
    answering(
      { message: "", [member]: [1, 2, 3], skipped_hashes: rows(skipped) },
      { body: { primary_key: "id", attributes: [{ attribute: "id", type: "Int" }] } },
    );
    expect(await run(provider, handle, statement)).toMatchObject({ changed: 3, warnings: [told], rows: [] });
  });
});

describe("an answer that is too large", () => {
  const large = (_request: unknown, response: { end: (text: string) => void }) => {
    response.end(JSON.stringify([{ a: "x".repeat(33 * 1_048_576) }]));
    return undefined;
  };

  test("says what to do, and on a later page that the pages in front of it count", async () => {
    server.operations.set("sql", large as Handler);
    const said = (offset: number) => refusalOf(run(provider, handle, "SELECT * FROM dog", page(offset, 5)));
    expect(await said(0)).toEqual({
      kind: "byte-budget-refusal",
      message: "The answer is larger than 32 MiB, the most one request may take. Ask for fewer rows or columns.",
    });
    expect((await said(5)).message).toBe(
      "The rows up to this page are larger than one request may take. Narrow the statement with WHERE.",
    );
  });

  test("of a table that is too wide is told as that on every page", async () => {
    answering(Array.from({ length: 2_301 }, (_, at) => ({ [`c${at}`]: 1 })));
    expect((await refusalOf(run(provider, handle, "SELECT * FROM dog", page(1, 2_300)))).message).toStartWith(
      "The result is a table of 2,300 rows and 2,300 columns",
    );
  });
});

test("a run of a name that is running is refused, and sends nothing", async () => {
  server.operations.set("sql", () => undefined);
  const controller = new AbortController();
  const first = refusalOf(run(provider, handle, "SELECT 1", { runId: "a", signal: controller.signal }));
  // oxlint-disable-next-line no-await-in-loop -- each look follows the one before it.
  while (server.requests.length === 0) await new Promise((later) => setTimeout(later, 2));
  expect((await refusalOf(run(provider, handle, "SELECT 1", { runId: "a" }))).message).toContain("already running");
  expect(server.requests).toHaveLength(1);
  controller.abort();
  expect((await first).kind).toBe("cancelled");
});
