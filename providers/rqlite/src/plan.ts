/**
 * The plan of a statement, in the format `sqlite-queryplan`: the two functions the manifest names under `editor.plan`,
 * by which Studio builds the statement that asks for it and draws it from the rows that come back. `EXPLAIN QUERY PLAN`
 * describes a statement and never runs it, so an estimate and an analysis are the same.
 */
import type { PlanRenderFunction, PlanStatementFunction } from "@libredb/provider-sdk/calls";
import type { PlanNodeDraft } from "@libredb/provider-sdk/plan";
import { classifySelectPrefix } from "@libredb/provider-sdk/sql";
import { isObject } from "./answer";

const FORMAT = "sqlite-queryplan";

function assertFormat(format: string): void {
  if (format !== FORMAT) throw new TypeError(`rqlite's plan functions read the format ${FORMAT}, not ${format}`);
}

/** A statement that is no SELECT is declined without a sentence. */
export const planStatement: PlanStatementFunction = (format, statement, _mode, grammar) => {
  assertFormat(format);
  if (classifySelectPrefix(statement, grammar) === null) return { declined: null };
  return { statement: `EXPLAIN QUERY PLAN ${statement}` };
};

interface Step {
  readonly id: number;
  readonly parent: number;
  readonly detail: string;
}

const isStep = (row: unknown): row is Step =>
  isObject(row) && typeof row.id === "number" && typeof row.parent === "number" && typeof row.detail === "string";

/** The plan's steps, each below the one it is a part of, which stands before it; null for rows that are no plan. */
export const renderPlan: PlanRenderFunction = (format, rows) => {
  assertFormat(format);
  const steps: readonly unknown[] = rows;
  if (steps.length === 0 || !steps.every(isStep)) return null;
  const root: PlanNodeDraft = { label: "Query Plan", children: [] };
  const nodes = new Map<number, PlanNodeDraft>();
  for (const { id, parent, detail } of steps) {
    const node: PlanNodeDraft = { label: detail, children: [] };
    (nodes.get(parent) ?? root).children.push(node);
    nodes.set(id, node);
  }
  return { root, raw: rows };
};
