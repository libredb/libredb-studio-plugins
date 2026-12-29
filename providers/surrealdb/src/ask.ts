/** The package's own statements: what one answers as plain values, and what one the server refuses is taken as. */
import { notSurrealdb } from "./errors";
import type { QueryRequest, Result, Send } from "./grpc-client";
import type { Scope } from "./names";
import { cellOf } from "./values";

/** A statement's answer as cells: the one value it answers, or its list. */
export function plain(result: Result | undefined): unknown {
  if (result === undefined) throw notSurrealdb();
  if ("error" in result) throw result.error;
  const cells = result.values.map((value) => cellOf(value));
  return result.single ? cells[0] : cells;
}

/** What each of the statements of `request` answered, one for each. */
export async function askMany(send: Send, request: QueryRequest, count: number): Promise<readonly Result[]> {
  const { results } = await send(request);
  if (results.length !== count) throw notSurrealdb();
  return results;
}

export async function ask(send: Send, text: string, scope: Scope): Promise<unknown> {
  const [result] = await askMany(send, { text, scope }, 1);
  return plain(result);
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array);

export function memberOf(value: unknown, name: string): unknown {
  return isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined;
}

/** The list `name` of an answer, or none where it has another shape. */
export function listOf(value: unknown, name: string): readonly unknown[] {
  const list = memberOf(value, name);
  return Array.isArray(list) ? list : [];
}

/** The text `name` of an entry of an answer. */
export function textOf(value: unknown, name: string): string | undefined {
  const text = memberOf(value, name);
  return typeof text === "string" ? text : undefined;
}
