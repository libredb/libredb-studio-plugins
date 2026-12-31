/**
 * One run of the editor's text. A read is answered part by part from one reader, which holds its place in the file
 * until the result is closed; a read that fits one part, and a count, are answered whole.
 */
import {
  type CallContext,
  type ExecuteAnswer,
  type PageBound,
  readerSource,
  type ResultSource,
  rowsSource,
  type SourceEnd,
} from "@libredb/provider-sdk/calls";
import { decodeValue } from "@libredb/provider-sdk/values";
import type { Reader } from "./child";
import { toThrown } from "./errors";
import type { Answered, Rows } from "./messages";
import type { Readers } from "./readers";
import { type AccessRequest, readRequest } from "./request";
import type { Runs } from "./runs";
import { shownSentence } from "./shown";

export interface ExecuteInput {
  readonly readers: Readers;
  readonly runs: Runs;
  readonly statement: string;
  readonly page: PageBound;
  readonly runId: string | undefined;
}

type RunAnswer = Omit<ExecuteAnswer, "executionTimeMs">;
type Named<Kind extends AccessRequest["kind"]> = Extract<AccessRequest, { readonly kind: Kind }>;

const MAX_NAMES = 10;

function leftOutWarning(names: readonly string[]): readonly string[] {
  if (names.length === 0) return [];
  const more = names.length > MAX_NAMES ? ` and ${names.length - MAX_NAMES} more` : "";
  const listed = `${names.slice(0, MAX_NAMES).join(", ")}${more}`;
  return [
    shownSentence(
      `Not read in this version: ${listed}. Calculated columns, attachments and columns with several values in one cell are left out.`,
    ),
  ];
}

const cells = (count: number): string => (count === 1 ? "1 cell" : `${count.toLocaleString("en-US")} cells`);

/** What is told of the cells that could not be read, by how many of them are shown and how many a condition met. */
function unreadWarnings({ unread, unmatched }: Pick<Rows, "unread" | "unmatched">): readonly string[] {
  return [
    ...(unread === 0 ? [] : [`${cells(unread)} could not be read. #Error stands in place of a value.`]),
    ...(unmatched === 0 ? [] : [`${cells(unmatched)} of the conditions could not be read. Their rows are left out.`]),
  ];
}

const warningsOf = (messages: readonly string[]) => messages.map((message) => ({ message }));

type Row = readonly unknown[];
const rowsOf = ({ rows }: Rows): readonly Row[] => decodeValue(rows) as readonly Row[];

/** The parts of a read that follow its first, from the reader that holds the place. */
function restOf(reader: Reader, first: Answered<"read">, offset: number): ResultSource {
  let part: Rows = first;
  let rows = rowsOf(first);
  let isFirst = true;
  let handed = 0;
  const later = { unread: 0, unmatched: 0 };
  return readerSource(first.columns, {
    async read() {
      if (!isFirst) {
        try {
          part = await reader.ask({ op: "next" });
        } catch (error) {
          throw toThrown(error);
        }
        rows = rowsOf(part);
        later.unread += part.unread;
        later.unmatched += part.unmatched;
      }
      isFirst = false;
      handed += rows.length;
      return { rows, done: part.done };
    },
    async close(): Promise<SourceEnd> {
      await reader.end();
      const warnings = warningsOf(unreadWarnings(later));
      return {
        ...(part.whole && offset === 0 ? { rowCount: handed } : {}),
        ...(warnings.length === 0 ? {} : { warnings }),
      };
    },
  });
}

async function read(reader: Reader, page: PageBound, { table, columns, where }: Named<"read">): Promise<RunAnswer> {
  const { offset, limit } = "unlimited" in page ? { offset: 0, limit: null } : page;
  const first = await reader.ask({ op: "read", table, columns, where, offset, limit });
  const warnings = warningsOf([...leftOutWarning(first.leftOut), ...unreadWarnings(first)]);
  const pageApplied = limit !== null;
  if (!first.done) return { results: [restOf(reader, first, offset)], warnings, pageApplied };
  await reader.end();
  const rows = rowsOf(first);
  const count = first.whole && offset === 0 ? rows.length : undefined;
  return { results: [rowsSource(first.columns, rows, count)], warnings, pageApplied };
}

async function count(reader: Reader, { table, where }: Named<"count">): Promise<RunAnswer> {
  const { count: rows, unmatched } = await reader.ask({ op: "count", table, where });
  await reader.end();
  return {
    results: [rowsSource([{ name: "count" }], [[rows]], 1)],
    warnings: warningsOf(unreadWarnings({ unread: 0, unmatched })),
    pageApplied: false,
  };
}

export async function runStatement(
  { readers, runs, statement, page, runId }: ExecuteInput,
  ctx: CallContext,
): Promise<RunAnswer> {
  const request = readRequest(statement);
  const run = runs.start(runId);
  let reader: Reader;
  try {
    reader = await readers.start("read", ctx, run.signal);
  } catch (error) {
    run.end();
    throw error;
  }
  void reader.gone.then(run.end);
  try {
    return request.kind === "read" ? await read(reader, page, request) : await count(reader, request);
  } catch (error) {
    await reader.end();
    throw error;
  }
}
