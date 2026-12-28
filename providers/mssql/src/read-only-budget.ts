/**
 * The agent read's budget check and the two sentences of its row and byte refusals, as Studio words them for every
 * provider: a copy of the four members of Studio's module the legacy SQL Server provider read
 * (src/lib/db/read-only-budget.ts at 99045ca7a: `assertReadOnlyBudget`, `rowBudgetSentence`, `byteBudgetSentence`
 * and `measureResultBytes`), which the package holds since it imports nothing from Studio.
 *
 * The check is fail-closed: the whole call is refused unless every field is a positive integer in range.
 */
import { QueryError } from "./errors";

/** One read-only statement's bounds: its time in milliseconds, and the rows and UTF-8 JSON bytes its answer may hold. */
export interface ReadOnlyStatementBudget {
  readonly statementTimeoutMs: number;
  readonly maxResultRows: number;
  readonly maxResultBytes: number;
}

/**
 * The ceiling of a statement timeout: a timeout beyond about 24 days is not a budget, and it is also the largest delay
 * `setTimeout` accepts (a larger one fires after 1 ms), so a deadline armed from it never fires early.
 */
const MAX_STATEMENT_TIMEOUT_MS = 2_147_483_647;

/**
 * Refuses a budget any field of which is not a positive integer in range.
 *
 * @throws {QueryError} Naming the first field out of range and its ceiling.
 */
export function assertReadOnlyBudget(budget: ReadOnlyStatementBudget): void {
  const fields: Array<[name: string, value: unknown, max: number]> = [
    ["statementTimeoutMs", budget?.statementTimeoutMs, MAX_STATEMENT_TIMEOUT_MS],
    ["maxResultRows", budget?.maxResultRows, Number.MAX_SAFE_INTEGER],
    ["maxResultBytes", budget?.maxResultBytes, Number.MAX_SAFE_INTEGER],
  ];
  for (const [name, value, max] of fields) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
      throw new QueryError(`Read-only execution budget field ${name} must be a positive integer <= ${max}`);
    }
  }
}

/** The refusal of a result past the row budget, which every reader decides by its kind and never by these words. */
export function rowBudgetSentence(rows: number, allowed: number): string {
  return `Read-only execution exceeded the row budget: ${rows} rows > ${allowed} allowed`;
}

/** The refusal of a result past the byte budget, the row sentence's twin. */
export function byteBudgetSentence(bytes: number, allowed: number): string {
  return `Read-only execution exceeded the byte budget: ${bytes} bytes > ${allowed} allowed`;
}

/**
 * Byte size of one row of a result set as it would be serialized to the caller. BigInt values have no JSON
 * representation, so they are measured as their decimal text.
 */
function measureRowBytes(row: unknown): number {
  return Buffer.byteLength(
    JSON.stringify(row, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value)),
  );
}

/**
 * The rows of a read as they come, of which no more are held than its budget allows. Past it every row is still counted
 * and measured, since the refusal says how much there was, and none is held.
 */
export class BudgetedRows {
  /** The rows, all of them while the read is within its budget and none once it is past it. */
  readonly rows: Record<string, unknown>[] = [];
  count = 0;
  /** The bytes of the rows as `measureResultBytes` counts them, starting with the brackets of an empty list. */
  bytes = "[]".length;

  constructor(private readonly budget: Pick<ReadOnlyStatementBudget, "maxResultRows" | "maxResultBytes">) {}

  take(row: Record<string, unknown>): void {
    if (this.count > 0) this.bytes += ",".length;
    this.count += 1;
    this.bytes += measureRowBytes(row);
    if (this.overRows || this.overBytes) this.rows.length = 0;
    else this.rows.push(row);
  }

  get overRows(): boolean {
    return this.count > this.budget.maxResultRows;
  }

  get overBytes(): boolean {
    return this.bytes > this.budget.maxResultBytes;
  }
}

/** Byte size of a result set: its rows, a comma between two of them and the brackets of the list. */
export function measureResultBytes(rows: readonly unknown[]): number {
  const commas = Math.max(rows.length - 1, 0);
  return rows.reduce<number>((bytes, row) => bytes + measureRowBytes(row), "[]".length + commas);
}
