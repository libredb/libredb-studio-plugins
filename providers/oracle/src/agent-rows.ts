/** The rows of an agent's read, asked for part after part until they end or are more than its budget allows. */
import { compactRecord } from "@libredb/provider-sdk/values";
import { readAgentAnswer } from "./agent-read";
import { ByteBudgetRefusal } from "./errors";
import { byteBudgetSentence, measureResultBytes, type ReadOnlyStatementBudget } from "./read-only-budget";
import { type ResultRows, RowTooLargeError, VALUE_MAX_BYTES } from "./rows";

/** What a value may take beside twice the byte budget: the driver reads no bound below the size of a plain text. */
const VALUE_MIN_BYTES = 65_536;

/**
 * The bytes one value of an agent's read may be sent with (`ExecuteOptions.maxLongSize`). A value that reaches it is
 * past the byte budget in every form, a national text of two bytes a letter included.
 */
export function agentValueBytes(budget: ReadOnlyStatementBudget): number {
  return Math.min(VALUE_MAX_BYTES, 2 * budget.maxResultBytes + VALUE_MIN_BYTES);
}

/**
 * Every row of an agent's result by place, or the refusal of one past the budget, of which no more is read than says so.
 * The bytes are those of the rows as records under `names`, as the budget counts them.
 */
export async function readAgentRows(
  result: ResultRows,
  names: readonly string[],
  budget: ReadOnlyStatementBudget,
): Promise<readonly (readonly unknown[])[]> {
  const rows: (readonly unknown[])[] = [];
  const records: Record<string, unknown>[] = [];
  // The brackets of one list hold every part, and a comma stands between two of them.
  let bytes = 1;
  for (let done = false; !done && rows.length <= budget.maxResultRows && bytes <= budget.maxResultBytes;) {
    // oxlint-disable-next-line no-await-in-loop -- one part after the other.
    const part = await result.read(budget.maxResultRows + 1 - rows.length).catch((error: unknown) => {
      const valueBytes = agentValueBytes(budget);
      if (!(error instanceof RowTooLargeError) || valueBytes === VALUE_MAX_BYTES) throw error;
      throw new ByteBudgetRefusal(byteBudgetSentence(valueBytes / 2, budget.maxResultBytes));
    });
    const read = part.rows.map((row) => compactRecord(names.map((name, place) => [name, row[place]])));
    if (read.length > 0) bytes += measureResultBytes(read) - 1;
    rows.push(...part.rows);
    records.push(...read);
    done = part.done;
  }
  readAgentAnswer({ rows: records }, budget);
  return rows;
}
