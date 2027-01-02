/**
 * Every call Studio makes of a session, in one order: the live check captures a real server's answers to them, and a
 * test makes them again over those answers. The nodes are those of tests/live/seed.ts.
 */
import { DGRAPH_FUNCTIONS } from "../../src/functions";
import { callContext, type openContext, type Read, readAll, refusalOf, served } from "./served";

const { dgraphTable, dgraphRowAction } = DGRAPH_FUNCTIONS.dgraph;

export const QUERIES = Object.freeze({
  click: dgraphTable(["Person"]) ?? "",
  edge: dgraphRowAction(["friend"], "nodes", { kind: "edge" }) ?? "",
  count: dgraphRowAction(["Person"], "count", { kind: "type" }) ?? "",
  values: "{ q(func: uid(0x10)) { uid name name@tr age height worth big born alive nick place secret } }",
  blocks:
    "{ old(func: ge(age, 40), orderasc: name) { name } all(func: has(<film/title>)) { <film/title> } none(func: eq(age, 1)) { uid } }",
  facets: "{ q(func: uid(0x10)) { name @facets friend @facets(since) { name } } }",
  groups: "{ q(func: has(age)) @groupby(age) { count(uid) } }",
  normalized: "{ q(func: uid(0x10)) @normalize { n: name friend { f: name } } }",
  recursed: "{ q(func: uid(0x10)) @recurse(depth: 3) { name friend } }",
  path: "{ path as shortest(from: 0x10, to: 0x12) { friend } q(func: uid(path)) { name } }",
  variables: "{ var(func: has(age)) { a as age } q() { avg(val(a)) max(val(a)) } }",
  twice: "{ q(func: uid(0x10)) { name: age name@* } }",
  unknown: "{ q(func: has(age)) @filter(has(agee)) { age nope } }",
  schema: "schema(pred: [name, friend]) { type index tokenizer reverse }",
});

const FAULTS = Object.freeze({
  syntax: "{\n  q(func: has(name)) {\n    name )\n  }\n}",
  function: "{\n  q(func: foo(name)) { name }\n}",
  index: "{ q(func: eq(height, 1)) { uid } }",
  order: "{ q(func: has(name), orderasc: nobody) { name } }",
  repeated: "{ q(func: has(name)) { name name } }",
  unused: "{ var(func: has(age)) { a as age } q(func: has(name)) { name } }",
  undefined: "query q($old: int!) { q(func: ge(age, $old)) { name } }",
  write: '{ set { <0x10> <name> "X" . } }',
});

/** What each call answered. */
export async function everyCall(opening: ReturnType<typeof openContext>) {
  const record = served();
  const { handle } = await record.open(opening);
  const execute = (statement: string, limit = 501, offset = 0) =>
    record.console.execute(handle, { statement, page: { limit, offset } }, callContext());
  const check = await record.testConnection?.check?.(handle, callContext());
  const { description } = await record.health(handle, callContext());
  const tree = (request: object) => record.objects?.tree?.(handle, request as never, callContext());
  const container: string[] = [];
  const counts = await tree({ action: "count", container });
  const described = await tree({ action: "describeMany", container, kind: "type", limit: 200 });
  const edges = await tree({ action: "describeMany", container, kind: "edge", limit: 200 });
  const panel = await record.monitoring?.panel?.(handle, { panel: "overview" } as never, callContext());
  const answers: Partial<Record<keyof typeof QUERIES, Read | string>> = {};
  for (const [name, statement] of Object.entries(QUERIES)) {
    // oxlint-disable-next-line no-await-in-loop -- one call after another, in the order of the capture.
    answers[name as keyof typeof QUERIES] = await execute(statement)
      .then(readAll)
      .catch(({ message }: Error) => message);
  }
  const faults: Partial<Record<keyof typeof FAULTS, object>> = {};
  for (const [name, statement] of Object.entries(FAULTS)) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    faults[name as keyof typeof FAULTS] = await refusalOf(execute(statement));
  }
  await record.close(handle, callContext());
  return { description, cautions: check?.cautions ?? [], counts, described, edges, panel, answers, faults };
}
