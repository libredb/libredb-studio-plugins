/**
 * Presto's explain format `presto-json`: the statement that asks a plan, and the plan drawn from what 0.300 and 0.287
 * answered (`tests/fixtures/presto`).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { SQL_GRAMMARS } from "../../src/grammar";
import { planStatement, renderPlan } from "../../src/plan";

const FORMAT = "presto-json";

interface Node {
  readonly label: string;
  readonly detail?: string;
  readonly metrics?: unknown;
  readonly children: readonly Node[];
}

function rowsOf(release: string, name: string): { statement: string; rows: Record<string, unknown>[] } {
  const captured = JSON.parse(
    readFileSync(new URL(`../fixtures/presto/${release}/plan-${name}.json`, import.meta.url), "utf8"),
  ) as { statement: string; columns: string[]; rows: unknown[][] };
  return {
    statement: captured.statement,
    rows: captured.rows.map((row) => Object.fromEntries(captured.columns.map((column, at) => [column, row[at]]))),
  };
}

/** The labels of a plan, each one indented by its depth. */
function outline(node: Node, depth = 0): string[] {
  return [`${" ".repeat(depth)}${node.label}`, ...node.children.flatMap((child) => outline(child, depth + 1))];
}

describe("the statement", () => {
  test.each(["estimate", "analyze"] as const)("asks the distributed plan in the mode %s", (mode) => {
    expect(planStatement(FORMAT, "SELECT 1", mode, SQL_GRAMMARS.presto)).toEqual({
      statement: "EXPLAIN (TYPE DISTRIBUTED, FORMAT JSON) SELECT 1",
    });
  });

  test("is declined for what is no SELECT", () => {
    expect(planStatement(FORMAT, "INSERT INTO t VALUES (1)", "estimate", SQL_GRAMMARS.presto)).toEqual({
      declined: null,
    });
  });
});

describe.each(["0.300", "0.287"])("a plan of %s", (release) => {
  test("has a tree for each fragment, each node labelled by its name and what it is about", () => {
    const plan = renderPlan(FORMAT, rowsOf(release, "join").rows);
    const lines = outline(plan?.root as Node);
    expect(lines.slice(0, 15)).toEqual([
      "4 fragments",
      " Fragment 0",
      "  Output[name, _col1]",
      "   TopN[5 by (count DESC_NULLS_LAST)]",
      "    LocalExchange[SINGLE] ()",
      "     RemoteSource[1]",
      " Fragment 1",
      "  TopNPartial[5 by (count DESC_NULLS_LAST)]",
      "   Project[projectLocality = LOCAL]",
      "    Aggregate(FINAL)[name][$hashvalue]",
      "     LocalExchange[HASH][$hashvalue] (name)",
      "      RemoteSource[2]",
      " Fragment 2",
      "  Aggregate(PARTIAL)[name][$hashvalue_20]",
      "   Project[projectLocality = LOCAL]",
    ]);
    expect(lines.some((line) => line.trim().startsWith("ScanFilterProject[table = TableHandle {"))).toBe(true);
  });

  test("states a node's details on one line, and the rows it expects where it says a number", () => {
    const plan = renderPlan(FORMAT, rowsOf(release, "values").rows);
    const output = (plan!.root as Node).children[0] as Node;
    expect(output).toMatchObject({ label: "Output[_col0]", detail: "_col0 := expr (1:48)", metrics: { estRows: 1 } });
    const [project] = output.children;
    expect(project?.children[0]).not.toHaveProperty("detail");
    const join = (renderPlan(FORMAT, rowsOf(release, "join").rows)!.root as Node).children[0]?.children[0];
    expect(join).toMatchObject({ detail: "_col1 := count (1:56)" });
    expect(join).not.toHaveProperty("metrics");
  });

  test("of a write is drawn too", () => {
    const lines = outline(renderPlan(FORMAT, rowsOf(release, "insert").rows)?.root as Node);
    expect(lines.some((line) => line.includes("TableCommit"))).toBe(true);
  });

  test("is none of Trino's format", () => {
    expect(renderPlan("trino-json", rowsOf(release, "values").rows)).toBeNull();
  });
});

test("rows that hold no plan of the format draw none", () => {
  for (const cell of [null, "not json", "{}", '{"0":{"name":"Output"}}', '{"0":{"plan":{"id":"1"}}}', '{"0":null}']) {
    expect(renderPlan(FORMAT, [{ "Query Plan": cell }])).toBeNull();
  }
  expect(renderPlan(FORMAT, [])).toBeNull();
});
