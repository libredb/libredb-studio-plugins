/**
 * The tree, read from what CUBRID 11.4 and 11.2 answered: which queries are sent, how a name goes into one, what the
 * rows become, and what is told of a list that is too long.
 */
import { describe, expect, test } from "bun:test";
import { MAX_DESCRIBED_COLUMNS, MAX_LISTED, MAX_OWNERS } from "../../src/objects";
import { catalogResult, foreignKeyRow } from "../helpers/broker";
import { catalogOf, CATALOGS, type Release } from "../helpers/catalog";
import { connected } from "../helpers/connected";
import { refusalOf } from "../helpers/served";
import { fetched, TYPE, type WireCell } from "../helpers/wire";

const RELEASES = Object.keys(CATALOGS) as Release[];
const SHOP = ["SHOP"];

const counted = (counts: Readonly<Record<string, number>>) =>
  Object.fromEntries(Object.entries(counts).map(([kind, count]) => [kind, { count }]));

describe.each(RELEASES)("the tree of %s", (release) => {
  test("has the owners, the kinds they have and each object at its path", async () => {
    const { on, unknown } = await catalogOf(release);
    expect((await on.tree({ action: "containers" })).containers.map(({ name }) => name)).toEqual([
      "CLERK",
      "DBA",
      "PUBLIC",
      "SHOP",
    ]);
    const routines = release === "11.4" ? 2 : 1;
    expect((await on.tree({ action: "count", container: SHOP })).counts).toEqual(
      counted({ table: 4, view: 1, procedure: routines, function: routines, serial: 1, synonym: 1, trigger: 1 }),
    );
    const paths: string[] = [];
    for (const kind of ["table", "view", "procedure", "function", "serial", "synonym", "trigger"]) {
      // oxlint-disable-next-line no-await-in-loop -- one kind follows another.
      const { objects } = await on.tree({ action: "list", container: SHOP, kind });
      for (const { path } of objects) paths.push(`${kind} ${path.join("|")}`);
    }
    // A partition is no table of its own, and a trigger stands under its table.
    expect(paths).toEqual([
      ...["table SHOP|customer", "table SHOP|odd na/me x", "table SHOP|orders", "table SHOP|part", "view SHOP|v_big"],
      ...(release === "11.4" ? ["procedure SHOP|p_do"] : []),
      "procedure SHOP|p_java",
      ...(release === "11.4" ? ["function SHOP|f_add"] : []),
      ...["function SHOP|f_java", "serial SHOP|s_no", "synonym SHOP|syn", "trigger SHOP|customer|t_ins"],
    ]);
    expect(unknown).toEqual([]);
  });

  test("describes a table with its types, keys and indexes", async () => {
    const { on } = await catalogOf(release);
    const { detail } = await on.tree({ action: "describe", path: [...SHOP, "orders"], kind: "table" });
    const column = (name: string, type: string, rest: object = {}) => ({
      name,
      type,
      nullable: true,
      isPrimary: false,
      ...rest,
    });
    const key = { nullable: false, isPrimary: true };
    expect(detail).toEqual({
      path: ["SHOP", "orders"],
      columns: [
        column("id", "BIGINT", key),
        column("line", "INTEGER", key),
        column("cust", "INTEGER"),
        column("amount", "NUMERIC(12,2)", { defaultValue: "0.00" }),
        column("rate", "DECIMAL(20,12)"),
      ],
      indexes: [
        { name: "fk_cust", columns: ["cust"], unique: false, constraint: "foreign-key" },
        { name: "i_amount", columns: ["amount", "cust"], unique: false },
        { name: "i_part", columns: ["cust"], unique: false },
        { name: "pk_orders_id_line", columns: ["id", "line"], unique: true, constraint: "primary-key" },
      ],
      foreignKeys: [
        {
          columnName: "cust",
          referencedTable: "customer",
          referencedPath: ["SHOP", "customer"],
          referencedColumn: "id",
        },
      ],
    });
    const customer = (await on.tree({ action: "describe", path: [...SHOP, "customer"], kind: "table" })).detail;
    expect(customer.columns.map(({ name, type }) => `${name} ${type}`)).toEqual([
      ...["id INTEGER", "name VARCHAR(50)", "mail VARCHAR(80)", "born DATE", "tag SET", "k ENUM", "note STRING"],
    ]);
    expect(customer.indexes).toContainEqual({
      name: "i_low",
      columns: ["lower([shop.customer].[name])"],
      unique: false,
    });
  });

  test("describes all tables at once as it describes each, and a routine by its path alone", async () => {
    const { on } = await catalogOf(release);
    const { details, truncated } = await on.tree({ action: "describeMany", container: SHOP, kind: "table" });
    expect(truncated).toBeUndefined();
    expect(details).toHaveLength(4);
    for (const each of details) {
      // oxlint-disable-next-line no-await-in-loop -- one table follows another.
      expect(await on.tree({ action: "describe", path: each.path, kind: "table" })).toEqual({ detail: each });
    }
    const path = [...SHOP, "f_java"];
    expect(await on.tree({ action: "describe", path, kind: "function" })).toEqual({
      detail: { path, columns: [], indexes: [], foreignKeys: [] },
    });
    expect((await on.tree({ action: "describeMany", container: SHOP, kind: "view", limit: 1 })).details).toHaveLength(
      1,
    );
  });

  test("shows a user of few rights what the server shows, and tells of no other object", async () => {
    const { on } = await catalogOf(release, "clerk");
    const { counts } = await on.tree({ action: "count", container: SHOP });
    expect([counts.table, counts.view, counts.synonym]).toEqual([{ count: 1 }, { count: 0 }, { count: 0 }]);
    expect((await refusalOf(on.tree({ action: "describe", path: [...SHOP, "nope"], kind: "table" }))).message).toBe(
      "SHOP.nope does not exist, or this user may not see it.",
    );
  });
});

/** A connection to a broker that answers a query by the first part of `answers` its text holds. */
const answering = (answers: Readonly<Record<string, readonly (readonly WireCell[])[]>>) =>
  connected((statement) => {
    const rows = Object.entries(answers).find(([part]) => statement.includes(part))?.[1] ?? [];
    const cells = rows[0] ?? [null];
    return {
      columns: cells.map((cell) => ({ name: "c", type: typeof cell === "number" ? TYPE.integer : TYPE.varchar })),
      rows,
      pageRows: 5_000,
    };
  });

test("a name goes into a query as a string alone, its quotes doubled, and one with a NUL into none", async () => {
  const { broker, on } = await answering({ "COUNT(*)": [[0]], db_class: [["t"]] });
  const owner = `O'Brien "x" \\`;
  await on.tree({ action: "list", container: [owner], kind: "table" });
  const sent = broker.statements().filter((each) => each.includes("db_class "));
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain(`WHERE owner_name = 'O''Brien "x" \\' AND is_system_class = 'NO'`);
  const refused = await refusalOf(on.tree({ action: "list", container: ["a\0' OR 1 = 1"], kind: "table" }));
  expect(refused).toMatchObject({ kind: "refused-before-send", message: expect.stringContaining("NUL") as string });
});

test("a name the encoding of the connection cannot write is the name of nothing", async () => {
  const { on } = await connected(undefined, {}, { connection: { textEncoding: "iso-8859-1" } });
  const refused = await refusalOf(on.tree({ action: "describe", path: ["SHOP", "한"], kind: "table" }));
  expect(refused.message).toBe("SHOP.한 does not exist, or this user may not see it.");
});

test("the owner the connection signed in as is marked", async () => {
  const { on } = await answering({ db_user: [["ALICE"], ["BOB"]] });
  expect((await on.tree({ action: "containers" })).containers).toEqual([
    { path: ["ALICE"], name: "ALICE", level: 0, isSessionDefault: true },
    { path: ["BOB"], name: "BOB", level: 0 },
  ]);
});

test("a trigger on another owner's table, or on none, stands under its owner", async () => {
  const { on } = await answering({
    "COUNT(*)": [[0]],
    db_trig: [
      ["own", "SHOP", "t"],
      ["far", "OTHER", "t"],
      ["none", null, null],
    ],
  });
  const { objects } = await on.tree({ action: "list", container: SHOP, kind: "trigger" });
  expect(objects.map(({ path }) => path)).toEqual([
    ["SHOP", "t", "own"],
    ["SHOP", "far"],
    ["SHOP", "none"],
  ]);
});

test("a foreign key to another owner's table names both", async () => {
  const names = ["PKTABLE_NAME", "PKCOLUMN_NAME", "FKTABLE_NAME", "FKCOLUMN_NAME", "KEY_SEQ"];
  const columns = names.map((name) => ({ name, type: name === "KEY_SEQ" ? TYPE.smallint : TYPE.varchar }));
  const cells: Readonly<Record<string, readonly WireCell[]>> = {
    "FROM db_attribute": ["t", "parent", "INSTANCE", "INTEGER", "10", "0", null, "YES"],
    "FROM db_index_key": ["t", "fk", "parent", null],
    "FROM db_index ": ["t", "fk", "NO", "NO", "YES"],
  };
  const { on } = await connected(
    (statement) => {
      const row = Object.entries(cells).find(([part]) => statement.includes(part))?.[1] ?? [null];
      return { columns: row.map(() => ({ name: "c", type: TYPE.varchar })), rows: [row] };
    },
    {
      intercept({ fn, args }) {
        if (fn === 9) return catalogResult(columns, 1, 77);
        const isOfKeys = fn === 8 && args[0]?.readInt32BE() === 77;
        return isOfKeys ? fetched([foreignKeyRow(["other.p.q", "id", "shop.t", "parent", 1])], 1, true) : undefined;
      },
    },
  );
  const { detail } = await on.tree({ action: "describe", path: ["SHOP", "t"], kind: "table" });
  expect(detail.foreignKeys).toEqual([
    {
      columnName: "parent",
      referencedTable: "OTHER.p.q",
      referencedPath: ["OTHER", "p.q"],
      referencedColumn: "id",
    },
  ]);
});

test("a list past its bound is refused whole", async () => {
  const { broker, on } = await answering({
    "COUNT(*)": [[0]],
    db_user: Array.from({ length: MAX_OWNERS + 1 }, (_, at) => [`U${at}`]),
  });
  expect((await refusalOf(on.tree({ action: "containers" }))).message).toBe(
    `This list holds more than ${MAX_OWNERS} names, which is more than Studio reads.`,
  );
  await on.tree({ action: "list", container: SHOP, kind: "serial" });
  expect(broker.statements().at(-1)).toEndWith(` LIMIT ${MAX_LISTED + 1}`);
});

test("tables whose columns pass the bound together are described up to the last whole one", async () => {
  const wide = 2_000;
  const rows = Array.from({ length: MAX_DESCRIBED_COLUMNS + 1 }, (_, at): WireCell[] => {
    const table = `t${String(Math.floor(at / wide)).padStart(3, "0")}`;
    return [table, `c${at}`, "INSTANCE", "INTEGER", null, "YES"];
  });
  const { on } = await connected((statement) => {
    if (statement.includes("FROM db_attribute WHERE owner_name")) {
      const names = ["class_name", "attr_name", "attr_type", "data_type", "prec", "scale", "default_value", "nullable"];
      return {
        columns: names.map((name) => ({
          name,
          type: name === "prec" || name === "scale" ? TYPE.integer : TYPE.varchar,
        })),
        rows: rows.map(([table, name, kind, type, none, nullable]) => [
          ...[table, name, kind, type, 10, 0, none, nullable].map((cell) => cell ?? null),
        ]),
        pageRows: 20_000,
      };
    }
    return statement.includes("COUNT(*)") ? { rows: [[101]] } : { columns: [{ name: "c", type: TYPE.varchar }] };
  });
  const { details, truncated } = await on.tree({ action: "describeMany", container: SHOP, kind: "table" });
  expect([details.length, details.at(-1)?.columns.length]).toEqual([100, wide]);
  expect(truncated).toEqual({
    limit: 100,
    reason: `The first 100 of 101 are described: they have ${MAX_DESCRIBED_COLUMNS} columns together, the most Studio reads at once.`,
  });
}, 20_000);
