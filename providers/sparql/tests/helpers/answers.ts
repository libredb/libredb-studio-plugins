/** Answers in parts, as the client hands them over, and the rows read from them. */
import type { Column, RowBatch } from "@libredb/provider-sdk/calls";
import { AnswerRows, type RowParser } from "../../src/rows";

export const SPARQL_JSON = "application/sparql-results+json";
export const N_TRIPLES = "application/n-triples";
const XSD = "http://www.w3.org/2001/XMLSchema#";

export const uri = (value: string) => ({ type: "uri", value });
export const text = (value: string) => ({ type: "literal", value });
export const typed = (value: string, name: string) => ({ type: "literal", value, datatype: `${XSD}${name}` });

/** The text of an answer to a SELECT, a row in each line. */
export function selected(vars: readonly string[], rows: readonly object[]): string {
  const lines = rows.map((row) => JSON.stringify(row)).join(",\n");
  return `{"head":{"vars":${JSON.stringify(vars)}},"results":{"bindings":[${lines}]}}`;
}

/** `body` cut behind each `size` bytes. */
export function partsOf(body: string | Buffer, size: number): Buffer[] {
  const bytes = Buffer.from(body as string);
  return Array.from({ length: Math.ceil(bytes.length / size) }, (_, at) => bytes.subarray(at * size, (at + 1) * size));
}

/** An answer of these parts, which fails with `failure` behind them where one is given. */
function answerOf(parts: readonly Buffer[], failure?: Error) {
  const left = [...parts];
  const answer = {
    closed: 0,
    reads: 0,
    async read(): Promise<Buffer | null> {
      answer.reads += 1;
      const part = left.shift();
      if (part === undefined && failure !== undefined) throw failure;
      return part ?? null;
    },
    close(): void {
      answer.closed += 1;
    },
  };
  return answer;
}

export interface ReadRows {
  readonly columns: readonly Column[];
  readonly rows: (readonly unknown[])[];
  readonly error?: unknown;
}

/** Every row of `body` read through `parser`, and the failure that ended them where one did. */
export async function readAll<R>(
  parser: RowParser<R>,
  parts: readonly Buffer[],
  page: { offset: number; limit: number } = { offset: 0, limit: Number.POSITIVE_INFINITY },
  failure?: Error,
): Promise<ReadRows> {
  const reader = new AnswerRows(answerOf(parts, failure), parser, { ...page, words: (said) => said });
  const rows: (readonly unknown[])[] = [];
  try {
    await reader.begin();
    for (let batch: RowBatch = { rows: [], done: false }; !batch.done;) {
      batch = await reader.next();
      rows.push(...batch.rows);
    }
    return { columns: reader.columns, rows };
  } catch (error) {
    return { columns: reader.columns, rows, error };
  }
}
