/**
 * The answer of one text, frame by frame: a beginning with the number of its statements, for each statement parts of a
 * list and a last one, or one value, or an error, and an end. What comes in another order, of another kind, or with
 * something missing is an answer that broke off, never one that is read as whole.
 */
import { brokenOff, type SurrealdbError } from "./errors";
import { statementFailure, type WireError } from "./refusals";
import type { WireValue } from "./wire-value";

/** A message of the answer, as the loader reads it: a member at its zero is absent. */
export interface WireResponse {
  readonly frame?: string;
  readonly begin?: { readonly statement_count?: number };
  readonly batch?: {
    readonly query_index?: number;
    readonly batch_index?: string;
    readonly kind?: string;
    readonly error?: WireError;
    readonly payload?: string;
    readonly values?: { readonly values?: readonly WireValue[] };
  };
  readonly end?: { readonly result_count?: number };
  readonly error?: WireError;
}

/** A message with the count of its fields (wire-parts.ts). */
export interface CountedResponse {
  readonly message: WireResponse;
  readonly parts: number;
}

export type Frame =
  /** The most statements the answer will have a result of. */
  | { readonly kind: "begin"; readonly statements: number }
  | {
      readonly kind: "rows";
      readonly index: number;
      readonly values: readonly WireValue[];
      /** Whether the statement answers one value and no list. */
      readonly single: boolean;
      readonly last: boolean;
      readonly parts: number;
    }
  /** The statement failed, and the rows it had answered do not stand. */
  | { readonly kind: "failed"; readonly index: number; readonly error: SurrealdbError }
  | { readonly kind: "end" };

const KINDS: Readonly<Record<string, { readonly single: boolean; readonly last: boolean }>> = {
  QUERY_RESPONSE_KIND_SINGLE: { single: true, last: true },
  QUERY_RESPONSE_KIND_BATCHED: { single: false, last: false },
  QUERY_RESPONSE_KIND_BATCHED_FINAL: { single: false, last: true },
};

/** Reads the frames of one answer; each call waits for the next, and none follows the end. */
export function createFrames(
  read: () => Promise<CountedResponse | undefined>,
  secretForms: readonly string[],
): () => Promise<Frame> {
  let statements: number | undefined;
  /** How many parts of each unfinished statement came. */
  const open = new Map<number, number>();
  const finished = new Set<number>();

  function batchOf(batch: NonNullable<WireResponse["batch"]>, parts: number): Frame {
    const index = batch.query_index ?? 0;
    const kind = Object.hasOwn(KINDS, batch.kind ?? "") ? KINDS[batch.kind ?? ""] : undefined;
    if (statements === undefined || index >= statements || finished.has(index) || kind === undefined) throw brokenOff();
    if (batch.error !== undefined && kind.last) {
      open.delete(index);
      finished.add(index);
      return { kind: "failed", index, error: statementFailure(batch.error, secretForms) };
    }
    const before = open.get(index) ?? 0;
    if (batch.error !== undefined || batch.payload !== "values" || Number(batch.batch_index ?? 0) !== before) {
      throw brokenOff();
    }
    if (kind.last) {
      open.delete(index);
      finished.add(index);
    } else open.set(index, before + 1);
    const values = batch.values?.values ?? [];
    if (kind.single && (values.length !== 1 || before > 0)) throw brokenOff();
    return { kind: "rows", index, values, ...kind, parts };
  }

  return async () => {
    const counted = await read();
    if (counted === undefined) throw brokenOff();
    const { message, parts } = counted;
    switch (message.frame) {
      case "begin":
        if (statements !== undefined) throw brokenOff();
        statements = message.begin?.statement_count ?? 0;
        return { kind: "begin", statements };
      case "batch":
        return batchOf(message.batch ?? {}, parts);
      case "error":
        throw statementFailure(message.error ?? {}, secretForms);
      case "end":
        // Fewer results than statements are no loss: a RETURN may leave a transaction early. None at all are.
        if (statements === undefined || open.size > 0 || (statements > 0 && finished.size === 0)) throw brokenOff();
        if ((message.end?.result_count ?? 0) !== finished.size) throw brokenOff();
        // The call has a status of its own behind the last frame, and is over only with it.
        if ((await read()) !== undefined) throw brokenOff();
        return { kind: "end" };
      default:
        throw brokenOff();
    }
  };
}
