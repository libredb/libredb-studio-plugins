/** The catalog's own statements: sent on its session, their few rows read whole and bounded. */
import type { ResultColumn } from "./columns";
import { RedshiftError } from "./errors";
import { unlessStopped } from "./pause";
import type { Session } from "./session";

/** The most that all statements of one call read. */
export const CALL_MAX_BYTES = 64 * 1024 * 1024;
/** What a row and each of its cells take in memory beside their text. */
const ROW_BYTES = 64;
const CELL_BYTES = 32;

/** What one call for the tree or a panel reads with. */
export interface Asking {
  readonly session: Session;
  readonly signal: AbortSignal;
  /** The bytes the call may still read. */
  readonly budget: { left: number };
}

/** The rows of an answer, each cell by the name of its column. */
export interface Answer {
  readonly rows: readonly unknown[][];
  readonly columns: readonly string[];
}

export interface Question {
  readonly text: string;
  readonly values?: readonly string[];
  /** The most rows that are read, and what is said where there are more. */
  readonly most: number;
  readonly tooMany: string;
}

export async function ask({ session, signal, budget }: Asking, question: Question): Promise<Answer> {
  const { text, values = [], most, tooMany } = question;
  let columns: readonly ResultColumn[] = [];
  const rows: unknown[][] = [];
  let refusal: string | undefined;
  await unlessStopped(
    session.send([{ text, values, described: true, limit: 0 }], {
      columns: (described) => {
        columns = described;
      },
      begins(size) {
        budget.left -= size + ROW_BYTES + columns.length * CELL_BYTES;
        if (rows.length === most) refusal ??= tooMany;
        else if (budget.left < 0) refusal ??= "The server's answer is larger than Studio reads for one view.";
        return refusal === undefined;
      },
      row: (cells) => void rows.push(cells),
      notice: () => {},
      complete: () => {},
    }),
    signal,
  ).catch((error: unknown) => {
    // The place of a fault is one in the package's own text, which nobody sees.
    if (error instanceof RedshiftError && error.facts.position !== undefined) {
      const { position: _, ...facts } = error.facts;
      throw new RedshiftError(error.kind, error.message, facts);
    }
    throw error;
  });
  if (refusal !== undefined) throw new RedshiftError("query", refusal);
  return { rows, columns: columns.map(({ name }) => name) };
}

/** The rows of `answer`, each read by the names of its columns. @throws Where one of `needed` is not among them. */
export function named(
  { rows, columns }: Answer,
  statement: string,
  needed: readonly string[],
): readonly ((name: string) => string | undefined)[] {
  const places = new Map(columns.map((name, index) => [name.toLowerCase(), index]));
  const lacking = needed.find((name) => !places.has(name));
  if (lacking !== undefined) {
    throw new RedshiftError("query", `The server's answer to ${statement} has no column ${lacking}.`);
  }
  return rows.map((row) => (name) => {
    const cell = row[places.get(name) ?? -1];
    // A column the server does not send reads as an empty cell, and so does an empty text.
    return cell === null || cell === undefined || cell === "" ? undefined : String(cell);
  });
}
