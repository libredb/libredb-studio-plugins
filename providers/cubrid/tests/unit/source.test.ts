/** The statement that makes each object, from what CUBRID 11.4 and 11.2 answered. */
import { describe, expect, test } from "bun:test";
import { SOURCE_CHARACTER_LIMIT } from "@libredb/provider-sdk/calls";
import { cubridProviderImpl } from "../../src/provider";
import { startBroker } from "../helpers/broker";
import { catalogOf, CATALOGS, type Release } from "../helpers/catalog";
import { connected } from "../helpers/connected";
import { callContext, openContext, refusalOf } from "../helpers/served";
import { errorOf, TYPE, type WireCell } from "../helpers/wire";

const RELEASES = Object.keys(CATALOGS) as Release[];
const at = (name: string) => ["SHOP", name];

describe.each(RELEASES)("the statement %s makes", (release) => {
  test("a view, a serial, a synonym and a trigger with", async () => {
    const { on } = await catalogOf(release);
    expect(await on.source(at("v_big"), "view")).toBe(
      `CREATE OR REPLACE VIEW "SHOP"."v_big" ("id", "amount") AS\nselect [shop.orders].[id], [shop.orders].[amount] from [shop.orders] [shop.orders] where [shop.orders].[amount]>100 COMMENT 'large ones'`,
    );
    expect(await on.source(at("s_no"), "serial")).toBe(
      `-- START WITH is the serial's present value.\nCREATE SERIAL "SHOP"."s_no"\nSTART WITH 10\nINCREMENT BY 5\nMINVALUE 10\nMAXVALUE 1000\nNOCYCLE\nNOCACHE`,
    );
    expect(await on.source(at("syn"), "synonym")).toBe(`CREATE OR REPLACE SYNONYM "SHOP"."syn" FOR "SHOP"."customer"`);
    expect(await on.source(["SHOP", "customer", "t_ins"], "trigger")).toStartWith(
      `CREATE TRIGGER "SHOP"."t_ins"\nAFTER INSERT ON "SHOP"."customer"\nEXECUTE insert into [shop.part]`,
    );
  });

  test("a table with is the server's own", async () => {
    const { on } = await catalogOf(release);
    const text = await on.source(at("orders"), "table");
    expect(text).toStartWith("CREATE TABLE [orders] ([id] BIGINT NOT NULL,");
    expect(text).toContain("REFERENCES [shop.customer] ([id]) ON DELETE CASCADE");
  });

  test("a routine in Java with names its owner only where the server takes that", async () => {
    const { on } = await catalogOf(release);
    const owner = release === "11.4" ? '"SHOP".' : "";
    expect(await on.source(at("f_java"), "function")).toBe(
      `CREATE OR REPLACE FUNCTION ${owner}"f_java"("a" INTEGER, "b" STRING) RETURN STRING\nAS LANGUAGE JAVA NAME 'Shop.f(int, java.lang.String) return java.lang.String' COMMENT 'j'`,
    );
    expect(await on.source(at("p_java"), "procedure")).toBe(
      `CREATE OR REPLACE PROCEDURE ${owner}"p_java"("a" INTEGER, "b" OUT INTEGER)\nAS LANGUAGE JAVA NAME 'Shop.p(int, int[])'`,
    );
  });

  test("is told as missing where there is no such object, and not shown to a user who may not read it", async () => {
    const { on } = await catalogOf(release);
    for (const kind of ["table", "serial"]) {
      // oxlint-disable-next-line no-await-in-loop -- one kind follows another.
      expect((await refusalOf(on.source(at("nope"), kind))).message).toBe(
        "SHOP.nope does not exist, or this user may not see it.",
      );
    }
    const clerk = await catalogOf(release, "clerk");
    expect(await clerk.on.source(at("orders"), "table")).toBe("");
    expect(await clerk.on.source(at("t_ins"), "trigger")).toBe("");
  });
});

test("a routine in the server's own language is the text that was stored", async () => {
  const { on } = await catalogOf("11.4");
  expect(await on.source(at("f_add"), "function")).toStartWith("CREATE OR REPLACE FUNCTION f_add(a IN integer");
  expect(await on.source(at("p_do"), "procedure")).toContain("FOR i IN 1..3 LOOP x := i; END LOOP;");
});

describe("a trigger", () => {
  /** Its row of db_trig and of db_trigger. */
  const trigger = (target: readonly WireCell[], body: readonly WireCell[]) =>
    connected((statement) => {
      const cells = statement.includes("FROM db_trigger ") ? body : target;
      return {
        columns: cells.map((cell) => ({ name: "c", type: typeof cell === "number" ? TYPE.integer : TYPE.varchar })),
        rows: [cells],
      };
    });
  const source = async (target: readonly WireCell[], body: readonly WireCell[]) =>
    (await trigger(target, body)).on.source(at("t"), "trigger");

  test("comes with its state, its order, its condition and both of its times", async () => {
    const target = ["SHOP", "c d", "e", "it's"];
    expect(await source(target, [1, "2.5", 0, 1, "new.e IS NULL", 3, 4, "it's"])).toBe(
      `CREATE TRIGGER "SHOP"."t"\nSTATUS INACTIVE\nPRIORITY 2.5\nBEFORE UPDATE ON "SHOP"."c d"("e")\nIF new.e IS NULL\nEXECUTE DEFERRED PRINT 'it''s' COMMENT 'it''s'`,
    );
    expect(await source([null, null, null, null], [2, "0", 8, 1, null, 1, 2, null])).toBe(
      `CREATE TRIGGER "SHOP"."t"\nBEFORE COMMIT\nEXECUTE REJECT`,
    );
    expect(await source([...target.slice(0, 2), null, null], [2, "0", 3, 2, "1 = 1", 2, 3, null])).toBe(
      `CREATE TRIGGER "SHOP"."t"\nAFTER STATEMENT DELETE ON "SHOP"."c d"\nIF 1 = 1\nEXECUTE INVALIDATE TRANSACTION`,
    );
  });

  test("of a form nobody knows is not shown", async () => {
    expect(await source(["SHOP", "t", null, null], [2, "0", 99, 1, null, 1, 1, "x"])).toBe("");
  });
});

/** What the record itself answers for the source of a view with `text`, or whose query the server refuses. */
async function partOf(text: WireCell | { readonly code: number; readonly message: string }) {
  const refusal = text !== null && typeof text === "object" && "code" in text ? text : undefined;
  const broker = await startBroker({
    script: (statement) => ({
      columns: [
        { name: "a", type: TYPE.varchar },
        { name: "b", type: TYPE.varchar },
      ],
      rows: statement.includes("db_vclass") && refusal === undefined ? [[text as WireCell, null]] : [["c", null]],
    }),
    intercept: ({ fn, text: asked }) =>
      refusal !== undefined && fn === 2 && asked.includes("db_vclass") ? errorOf(refusal) : undefined,
  });
  const impl = cubridProviderImpl();
  const { handle } = await impl.open(openContext(broker.port));
  try {
    const answer = await impl.objects?.source?.(handle, { path: at("v"), kind: "view" }, callContext());
    return answer?.parts[0];
  } finally {
    await impl.close(handle, callContext());
    await broker.stop();
  }
}

test("what cannot be shown says why, and a text past Studio's bound says that it was cut", async () => {
  expect(await partOf(null)).toMatchObject({ unavailable: "This user may not read the definition." });
  expect(await partOf({ code: -494, message: "SELECT is not authorized on t." })).toMatchObject({
    unavailable: "This user may not read the definition.",
  });
  const long = await partOf("x".repeat(SOURCE_CHARACTER_LIMIT + 1));
  expect(long).toMatchObject({ truncated: { limit: SOURCE_CHARACTER_LIMIT }, origin: "rendered" });
  expect((long as { text: string }).text).toHaveLength(SOURCE_CHARACTER_LIMIT);
  expect(await refusalOf(partOf({ code: -1, message: "other" }))).toMatchObject({ message: "other" });
});
