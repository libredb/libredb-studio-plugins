/** The one form of an UPDATE and a DELETE that is sent, and the types its conditions are held to. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { verdictOf } from "../../src/gate";
import { readText } from "../../src/texts";
import { type FakeServer, fakeServer, type Handler, notPermitted } from "../helpers/fake-server";
import { refusedIn } from "../helpers/refused";
import { callContext, type Handle, openContext, refusalOf, run, served } from "../helpers/served";

const kindOf = (text: string, isBefore54 = false) => verdictOf(readText(text), isBefore54).kind;
const refusal = (text: string, isBefore54 = false): string => refusedIn(() => verdictOf(readText(text), isBefore54));
const writes = (condition: string) => [
  `UPDATE shop.dog SET a = 1 WHERE ${condition}`,
  `DELETE FROM shop.dog WHERE ${condition}`,
];

describe("the WHERE of a write", () => {
  test.each([
    "id = 1",
    "`the id` = 'x' AND a = -1.5",
    "a = TRUE AND b = false AND c = 'it''s'",
    "a IN ('x', 'y') AND b = 3 AND c IN (1, 2) AND d = 5",
    "b > 3",
    "b <= -5",
    "a IN (1, -2, 3)",
  ])("%s is sent", (condition) => {
    for (const text of writes(condition)) expect(kindOf(text)).toBeDefined();
  });

  test.each([
    "a",
    "a = ",
    "a = 1 b = 2",
    "a = 1 AND",
    "AND a = 1",
    "a == 1",
    "a <> 1",
    "a != 'x'",
    "NOT a = 1",
    "(a = 1)",
    "a = (1)",
    "a = b",
    "a = 1 + 1",
    "a + 1 = 2",
    "1 = a",
    "1 < a",
    "a = NULL",
    "a IS NULL",
    "a IS NOT NULL",
    "a LIKE 'x%'",
    "a BETWEEN 1 AND 2",
    "a NOT IN ('x', 'y')",
    "a IN ()",
    "a IN ('x' 'y')",
    "a IN ('x', b)",
    "a IN 'x'",
    "a = ANY ('x', 'y')",
    "UPPER(a) = 'X'",
    "a = UPPER('x')",
    "shop.dog.a = 1",
    "dog.a = 1",
    "CASE a WHEN 1 THEN TRUE END",
    "a REGEXP 'x'",
    "a = 1 = TRUE",
    "a = 1 XOR b = 2",
    "a = - -1",
    "a > 1 AND a < 5",
    "a = 1 AND b >= 2",
    "a = 1 OR a = 2",
  ])("%s is refused, with what to do", (condition) => {
    for (const text of writes(condition)) expect(refusal(text)).toContain("write them by their key");
  });

  test("names a column like a constant in backticks", () => {
    for (const name of ["True", "true", "FALSE", "null", "current_date", "Current_Timestamp", "curdate"]) {
      for (const text of [...writes(`${name} = TRUE AND a = 1`), `UPDATE shop.dog SET ${name} = 1`]) {
        expect(refusal(text)).toContain(`${name} is a word of SQL here. Write a name like it in backticks.`);
      }
      for (const text of writes(`\`${name}\` = TRUE AND a = 1`)) expect(kindOf(text)).toBeDefined();
    }
  });

  test("takes a column whose name only begins like such a word for a name", () => {
    for (const text of [...writes("current_price = 1.5"), "UPDATE shop.dog SET current_status = current_user"]) {
      expect(kindOf(text)).toBeDefined();
    }
  });

  test("says to write the time itself where a SET names the server's", () => {
    for (const word of ["CURRENT_TIMESTAMP", "current_date", "CurDate"]) {
      const said = refusal(`UPDATE shop.dog SET seen = ${word} WHERE id = 1`);
      expect(said).toBe(
        `${word} is a word of SQL here. Behind the = of a SET write the time itself, in quotes. Nothing was sent.`,
      );
    }
  });

  test("sets no column to a word that stands for a value of its own", () => {
    expect(refusal("UPDATE shop.dog SET a = CURRENT_DATE")).toContain("CURRENT_DATE is a word of SQL here.");
  });

  test("names each value of an IN once", () => {
    for (const text of [...writes("a IN ('x', 'y', 'x')"), ...writes("a IN (5, 5.0)")])
      expect(refusal(text)).toContain("each value of an IN once");
    for (const text of writes("a IN (5, '5')")) expect(kindOf(text)).toBeDefined();
  });

  test("names a column once", () => {
    for (const text of writes("a = 1 AND b = 2 AND `a` IN (1, 2)"))
      expect(refusal(text)).toContain("each column stands in one condition");
  });

  test("holds no quote inside a text before 5.4", () => {
    for (const text of [...writes("name = 'O''Brien'"), ...writes('a IN ("x", "y\'s")')]) {
      expect(kindOf(text)).toBeDefined();
      expect(refusal(text, true)).toContain("a quote inside a text");
    }
    expect(kindOf("UPDATE shop.dog SET a = 'O''Brien', b = \"it's\" WHERE id = 1", true)).toBe("update");
  });
});

describe("the SET of an UPDATE", () => {
  test("reads another column by a name without backticks alone", () => {
    for (const text of ["SET a = `b`", "SET a = 1, b = `KEY` WHERE id = 1", "SET a = `the b` WHERE id = 1"]) {
      expect(refusal(`UPDATE shop.dog ${text}`)).toContain("without backticks");
    }
  });

  test.each(["a = 1, `b c` = -2.5, d = 'it''s', e = '5', f = TRUE, g = NULL", "a = b"])(
    "%s is sent, with a WHERE and without one",
    (list) => {
      expect(kindOf(`UPDATE shop.dog SET ${list}`)).toBe("update");
      expect(kindOf(`UPDATE shop.dog SET ${list} WHERE id = 1`)).toBe("update");
    },
  );

  test.each([
    "price = 1,5",
    "a = 1, 5, b = 4",
    "a = 1,",
    "a",
    "'a' = 1",
    "dog.a = 1",
    "a = UPPER(a)",
    "a = (1)",
    "a = 1 + 1",
    "a = 1 + b",
    "a = b + c",
    "a = a + 1",
    "a = b * 1.5, c = 1",
    "a = b % 2",
    "a = b || 'x'",
    "a = b = 1",
    "a = 1 + b = 2",
    "a = CASE WHEN b = 1 THEN 2 END",
    "a == 1",
  ])("%s is refused, with what to do", (list) => {
    expect(refusal(`UPDATE shop.dog SET ${list}`)).toContain("Behind SET");
    expect(refusal(`UPDATE shop.dog SET ${list} WHERE id % 2 = 0`)).toContain("Nothing was sent.");
  });
});

const provider = served();
let server: FakeServer;
let handle: Handle;
beforeAll(async () => {
  server = await fakeServer();
  ({ handle } = await provider.open(openContext(server.port)));
});
beforeEach(() => {
  server.requests.length = 0;
  server.operations.clear();
  server.operations.set("sql", { body: { update_hashes: [1], deleted_hashes: [1] } });
});
afterAll(async () => {
  await provider.close(handle, callContext());
  await server.close();
});

const TYPED = [
  { attribute: "id", type: "ID", is_primary_key: true },
  { attribute: "age", type: "Int" },
  { attribute: "far", type: "Long", indexed: true },
  { attribute: "price", type: "Float" },
  { attribute: "name", type: "String" },
  { attribute: "other", type: "ID" },
  { attribute: "good", type: "Boolean" },
  { attribute: "any", type: "Any", indexed: true },
  { attribute: "born", type: "Date" },
  { attribute: "big", type: "BigInt", indexed: true },
  { attribute: "tags", type: "[String]", indexed: true },
];
const FREE = [
  { attribute: "id", is_primary_key: true },
  { attribute: "a", indexed: true },
  { attribute: "slow", indexed: false },
];
const table = (schema_defined: boolean, attributes: readonly object[]): Handler => ({
  body: { name: "dog", primary_key: "id", schema_defined, attributes },
});
const withKey = (type: string): Handler => table(true, [{ attribute: "id", type, is_primary_key: true }]);
const asked = () => server.requests.map(({ operation, sql }) => sql ?? operation);

/** Expects each condition to be sent behind the description of its table, or none of them. */
async function conditions(described: Handler, sent: boolean, each: readonly string[]): Promise<void> {
  server.operations.set("describe_table", described);
  for (const text of each.flatMap(writes)) {
    server.requests.length = 0;
    const call = run(provider, handle, text);
    if (sent) {
      // oxlint-disable-next-line no-await-in-loop -- each run is seen by itself.
      expect((await call).changed).toBe(1);
      expect(asked()).toEqual(["describe_table", text]);
    } else {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const { kind, message } = await refusalOf(call);
      expect({ kind, message }).toEqual({
        kind: "refused-before-send",
        message: expect.stringMatching(/write them by the key|one value of its type/),
      });
      expect(asked()).toEqual(["describe_table"]);
    }
  }
}

describe("a condition of a table with types", () => {
  test("that fits the type of its column is sent", () =>
    conditions(table(true, TYPED), true, [
      "age = 3 AND far = -5 AND price = 1.5",
      "far > -5",
      "price <= 1.5",
      "price IN (1, 2.5)",
      "name = 'x' AND other = '5'",
      "name = ''",
      "name IN ('x', 'y')",
      "good = TRUE",
      "id = '5'",
      "id = 'true'",
      "id IN ('x', 'y')",
      `name = '${"n".repeat(2_000)}'`,
      `id = '${"k".repeat(256)}'`,
      `id = '${"''".repeat(256)}'`,
    ]));

  test("that does not is refused", () =>
    conditions(table(true, TYPED), false, [
      "age = '3'",
      "age = TRUE",
      "name = 5",
      "name = TRUE",
      "name > 'x'",
      "name = 'true'",
      "name IN ('x', '5')",
      "good = 1",
      "good = 'true'",
      "good IN (TRUE, FALSE)",
      "any = 1",
      "any = 'x'",
      "born = '2026-01-01T00:00:00Z'",
      "big = 5",
      "tags = 'x'",
      "id > 'x'",
      "id = 'x' AND any = 1",
      "other = ''",
      "other IN ('', 'x')",
      "id = ''",
    ]));
});

test("several keys that are numbers are compared one by one", async () => {
  server.operations.set("describe_table", table(false, FREE));
  for (const text of writes("id IN (1, 2)")) {
    // oxlint-disable-next-line no-await-in-loop -- one write after the other.
    expect((await refusalOf(run(provider, handle, text))).message).toContain("by = with one value of its type");
  }
});

test("the key of a row is not set", async () => {
  server.operations.set("describe_table", table(false, FREE));
  for (const text of [
    "UPDATE shop.dog SET id = 2 WHERE id = 1",
    "UPDATE shop.dog SET a = 9, `id` = a WHERE a = 1",
    "UPDATE shop.dog SET a = 9, id = 2",
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one write after the other.
    const { message } = await refusalOf(run(provider, handle, text));
    expect(message).toContain("INSERT a row with the new key");
  }
  expect(server.sent()).toEqual([]);
});

test("a condition of a table without types is one of equality", async () => {
  await conditions(table(false, FREE), true, [
    "a = 1 AND id = 5",
    "a = 'x'",
    "a = FALSE",
    "a = '5'",
    "a IN ('x', '')",
    "id = 'true'",
  ]);
  await conditions(table(false, FREE), false, [
    "a > 1",
    "a = 'TRUE'",
    "a = 'null'",
    "a IN (1, 2)",
    "a IN ('x', '5')",
    "a IN (TRUE, 'x')",
    "id IN (1, 2)",
    "id > 5",
    "id = ''",
    "slow = 1",
  ]);
});

test("a key of another type is compared with what Harper reads as its value", async () => {
  await conditions(withKey("Int"), true, ["id = 5", "id IN (1, 2)", "id > 5"]);
  await conditions(withKey("Int"), false, ["id = '5'"]);
  await conditions(withKey("BigInt"), true, ["id = 5", "id = -5", "id = '9223372036854775807'"]);
  await conditions(withKey("BigInt"), false, ["id = '5'", "id = 'x'", "id = TRUE", "id > 5", "id IN (1, 2)"]);
  await conditions(withKey("Any"), true, ["id = 5", "id = 'x'"]);
  await conditions(withKey("Any"), false, ["id = '5'", "id = 'true'", "id = '2026-01-01T00:00:00Z'", "id = TRUE"]);
  await conditions(withKey("Date"), false, ["id = '2026-01-01T00:00:00Z'", "id = 5"]);
});

test("a key stands alone where it is compared with a text such as 'true'", async () => {
  server.operations.set("describe_table", table(true, TYPED));
  for (const text of writes("id = 'TRUE' AND age = 1")) {
    // oxlint-disable-next-line no-await-in-loop -- one text after the other.
    expect((await refusalOf(run(provider, handle, text))).message).toContain("stands alone");
  }
  expect(server.sent()).toEqual([]);
});

test("the condition of a key of the type BigInt stands alone", async () => {
  server.operations.set(
    "describe_table",
    table(true, [...(TYPED.slice(1) as object[]), { attribute: "id", type: "BigInt", is_primary_key: true }]),
  );
  const { message } = await refusalOf(run(provider, handle, "DELETE FROM shop.dog WHERE age = 1 AND id = 5"));
  expect(message).toContain("stands alone");
  expect(server.sent()).toEqual([]);
});

test("a column that the table does not have is neither compared nor read, and a new one may be set", async () => {
  server.operations.set("describe_table", table(false, FREE));
  for (const [text, words] of [
    ["DELETE FROM shop.dog WHERE missing = 1", "missing"],
    ["DELETE FROM shop.dog WHERE A = 1 AND id = 1", "names by case"],
    ["UPDATE shop.dog SET a = Rex WHERE id = 1", "A text stands in quotes"],
    ["UPDATE shop.dog SET a = Rex", "Rex"],
    ["UPDATE shop.dog SET a = CURRENT_DATE WHERE id = 1", "CURRENT_DATE"],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one write after the other.
    const { kind, message } = await refusalOf(run(provider, handle, text));
    expect(kind).toBe("refused-before-send");
    expect(message).toContain(words);
  }
  expect(server.sent()).toEqual([]);
  await run(provider, handle, "UPDATE shop.dog SET missing = a WHERE id = 1");
  expect(server.sent()).toHaveLength(1);
});

test("a write goes by the key alone where the key may be a number or a text", async () => {
  const columns = [
    { attribute: "far", type: "Long", indexed: true },
    { attribute: "age", type: "Int" },
  ];
  const keyed = (type?: string) => table(true, [{ attribute: "id", type, is_primary_key: true }, ...columns]);
  const [byKey, byOther] = [
    ["UPDATE shop.dog SET age = -1 WHERE id = 5", "DELETE FROM shop.dog WHERE id = -5"],
    [
      "UPDATE shop.dog SET age = 1 WHERE far = -5",
      "UPDATE shop.dog SET age = -1 WHERE far = 5",
      "DELETE FROM shop.dog WHERE far > -5",
      "DELETE FROM shop.dog WHERE far IN (5, -5)",
      "DELETE FROM shop.dog WHERE age = 5",
    ],
  ];
  const indexed = ["UPDATE shop.dog SET age = 1 WHERE far = 5", "DELETE FROM shop.dog WHERE far = 5 AND age = 3"];
  for (const type of ["Int", "Long", "Float", "String", "ID"]) {
    server.operations.set("describe_table", keyed(type));
    for (const text of [...(/^(?:Int|Long|Float)$/.test(type) ? byKey : []), ...byOther, ...indexed]) {
      // oxlint-disable-next-line no-await-in-loop -- one write after the other.
      expect((await run(provider, handle, text)).changed).toBe(1);
    }
  }
  for (const type of ["Any", "BigInt", "Date", undefined]) {
    server.operations.set("describe_table", keyed(type));
    for (const text of [...(type === "Date" ? [] : byKey), ...indexed]) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await run(provider, handle, text)).changed).toBe(1);
    }
    server.requests.length = 0;
    for (const text of byOther) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await refusalOf(run(provider, handle, text))).message).toContain("name the row by its key alone");
    }
    expect(server.sent()).toEqual([]);
  }
  await conditions(table(false, FREE), true, ["id = -5", "a = 5 AND id = 5"]);
  server.requests.length = 0;
  for (const text of [...writes("a = -5"), ...writes("id = 5 AND a = -5"), "UPDATE shop.dog SET a = -1 WHERE a = 1"]) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect((await refusalOf(run(provider, handle, text))).message).toContain("name the row by its key alone");
  }
  expect(server.sent()).toEqual([]);
});

test("a key of more than 256 characters is not looked for", async () => {
  for (const described of [withKey("ID"), withKey("String"), withKey("Any"), table(false, FREE)]) {
    server.operations.set("describe_table", described);
    for (const condition of [`id = '${"k".repeat(257)}'`, `id = '${"k".repeat(1_900)}'`]) {
      for (const text of writes(condition).map((each) => each.replace("SET a = 1", "SET b = 1"))) {
        // oxlint-disable-next-line no-await-in-loop -- one write after the other.
        expect((await refusalOf(run(provider, handle, text))).message).toContain("256 characters");
      }
    }
  }
  expect(server.sent()).toEqual([]);
});

describe("a write without a WHERE", () => {
  const EVERY = ["DELETE FROM shop.dog", "UPDATE shop.dog SET a = 1"];
  const LEFT_OUT = [
    "Harper can leave rows out of a write without a WHERE, and out of COUNT(*) too. Compare the number of changed rows with what SELECT * FROM table ORDER BY key answers.",
  ];

  test("says that rows may be left out where a key may be a number or a text", async () => {
    for (const described of [table(false, FREE), withKey("Any"), withKey("BigInt"), withKey("Date")]) {
      server.operations.set("describe_table", described);
      for (const text of EVERY) {
        // oxlint-disable-next-line no-await-in-loop -- one write after the other.
        expect(await run(provider, handle, text)).toMatchObject({ changed: 1, warnings: LEFT_OUT });
      }
    }
  });

  test("says it of no other table, unless it changed no row", async () => {
    for (const type of ["Int", "Long", "Float", "String", "ID"]) {
      server.operations.set("describe_table", withKey(type));
      for (const text of EVERY) {
        server.operations.set("sql", { body: { update_hashes: [1], deleted_hashes: [1] } });
        // oxlint-disable-next-line no-await-in-loop -- one write after the other.
        expect((await run(provider, handle, text)).warnings).toEqual([]);
        server.operations.set("sql", { body: { update_hashes: [], deleted_hashes: [] } });
        // oxlint-disable-next-line no-await-in-loop -- as above.
        expect(await run(provider, handle, text)).toMatchObject({ changed: 0, warnings: LEFT_OUT });
      }
    }
    for (const text of writes("id = 5")) {
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect((await run(provider, handle, text.replace("5", "'x'"))).warnings).toEqual([]);
    }
  });

  test("is a DELETE that is sent where the server does not describe the table", async () => {
    server.operations.set("describe_table", notPermitted("describe_table"));
    for (const text of ["DELETE FROM shop.dog", "DELETE FROM dog"]) {
      server.requests.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- one write after the other.
      expect(await run(provider, handle, text)).toMatchObject({ changed: 1, warnings: LEFT_OUT });
      expect(asked()).toEqual(["describe_table", text]);
    }
  });
});

describe("the description of the table", () => {
  test("that never came leaves every row as it was", async () => {
    server.operations.set("describe_table", (_request, response) => {
      response.destroy();
      return undefined;
    });
    expect((await refusalOf(run(provider, handle, "DELETE FROM shop.dog"))).message).toEndWith("Nothing was run.");
    expect(server.sent()).toEqual([]);
  });

  test("needs the database of the table", async () => {
    for (const text of ["DELETE FROM dog WHERE id = 1", "UPDATE dog SET a = 1"]) {
      // oxlint-disable-next-line no-await-in-loop -- one write after the other.
      expect((await refusalOf(run(provider, handle, text))).message).toContain("database.table");
    }
    expect(asked()).toEqual([]);
  });

  test.each([
    ["refused", notPermitted("describe_table"), "permission", "not permitted"],
    ["of another form", { body: [] }, "connection", "Nothing was run."],
    ["without attributes", { body: { primary_key: "id", schema_defined: true } }, "connection", "Nothing was run."],
    ["without a key", { body: { schema_defined: false, attributes: [] } }, "connection", "Nothing was run."],
    ["broken off", (_request, response) => void response.destroy(), "connection", "Nothing was run."],
  ] as readonly (readonly [string, Handler, string, string])[])(
    "that is %s ends the run, and nothing is told as open",
    async (_name, handler, kind, words) => {
      server.operations.set("describe_table", handler);
      const said = await refusalOf(run(provider, handle, "DELETE FROM shop.dog WHERE id = 1"));
      expect(said.kind).toBe(kind);
      expect(said.message).toContain(words);
      expect(said.message).not.toContain("may have");
      expect(asked()).toEqual(["describe_table"]);
    },
  );

  test("that a cancel or the end of the time cuts off leaves the write unsent", async () => {
    const abort = new AbortController();
    server.operations.set("describe_table", () => void abort.abort());
    const cancelled = await refusalOf(
      run(provider, handle, "DELETE FROM shop.dog WHERE id = 1", { signal: abort.signal }),
    );
    expect(cancelled.message).toBe("The statement was cancelled before it was sent. Nothing was run.");
    server.operations.set("describe_table", () => undefined);
    const late = await refusalOf(run(provider, handle, "DELETE FROM shop.dog WHERE id = 1", { deadlineMs: 150 }));
    expect(late.message).toContain("Nothing was run.");
    expect(asked()).toEqual(["describe_table", "describe_table"]);
  });
});
