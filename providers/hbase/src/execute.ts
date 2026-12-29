/** One run of the editor's text: read, held against the connection's policy, and answered part by part. */
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import { withinTotal } from "./answer-total";
import { familiesIn } from "./answers";
import type { Send } from "./client";
import { type EditorCommand, type ReadCommand, readCommand } from "./command";
import { HBaseError, refusedBeforeSend } from "./errors";
import { pagedRead, type Reading, type Row } from "./pages";
import type { Positions } from "./positions";
import { CELL_COLUMNS, heldCell, heldRow, WRITE_COLUMNS } from "./rows";
import type { Run } from "./runs";
import { type CellReading, readCells } from "./scan";
import { checkColumns, each, listNamespaces, listTables, schemaOf, tablesOf } from "./tables";
import { refuseWrite } from "./write-policy";
import { write } from "./writes";

export interface RunInput {
  readonly send: Send;
  /** Fires where the run is stopped, and not where its time is over. */
  readonly stop: AbortSignal;
  readonly positions: Positions;
  readonly run: Run;
  readonly readOnly: boolean;
  readonly statement: string;
  readonly page: PageBound;
}

interface Plan {
  readonly columns: readonly string[];
  readonly first: Reading;
}

/** A result whose rows come at once. */
const answered = (columns: readonly string[], rowsOf: (send: Send) => Promise<readonly Row[]>): Plan => ({
  columns,
  first: async (send) => ({ rows: (await rowsOf(withinTotal(send))).map(heldRow), next: undefined }),
});

/** A reading of cells as one of rows. */
const rowsOf =
  (cells: CellReading): Reading =>
  async (send, count) => {
    const { cells: read, next } = await cells(send, count);
    return { rows: read.map(heldCell), next: next === undefined ? undefined : rowsOf(next) };
  };

function readPlan({ table, range }: ReadCommand): Plan {
  return {
    columns: CELL_COLUMNS,
    first: async (send, count) => {
      await checkColumns(send, table, range.columns);
      return rowsOf(readCells(table, range))(send, count);
    },
  };
}

/** The most cells of a description: each family has one for every setting any of them has. */
const MAX_SETTINGS = 100_000;

/** The families of a table with their settings, whose names come from the server. */
async function describePlan(send: Send, table: string): Promise<Plan> {
  const families = familiesIn((await schemaOf(withinTotal(send), table)).body);
  const settings = [...new Set(families.flatMap((family) => Object.keys(family)))].filter((name) => name !== "name");
  if (settings.length * families.length > MAX_SETTINGS) {
    throw new HBaseError("byte-budget-refusal", "This table has more settings than one result shows. See its source.");
  }
  const shown = (family: object, name: string): string | null => {
    const value: unknown = Object.hasOwn(family, name) ? family[name as never] : null;
    return typeof value === "string" || value === null ? value : JSON.stringify(value);
  };
  const columns = ["family", ...settings];
  const rows = families.map((family) => columns.map((name, at) => (at === 0 ? family.name : shown(family, name))));
  return { columns, first: async () => ({ rows: rows.map(heldRow), next: undefined }) };
}

async function planOf(command: EditorCommand, { send, stop }: RunInput): Promise<Plan> {
  switch (command.name) {
    case "scan":
    case "get":
      return readPlan(command);
    case "put":
    case "deleteall":
      return answered(WRITE_COLUMNS, async (within) => [await write(within, command, stop)]);
    case "list":
      return answered(["namespace", "table"], async (within) => {
        const tables = await each(await listNamespaces(within), async (namespace) =>
          // One that went since it was listed is left out.
          ((await tablesOf(within, namespace)) ?? []).map((table) => [namespace, table]),
        );
        return tables.flat();
      });
    case "list_namespace":
      return answered(["namespace"], async (within) => (await listNamespaces(within)).map((name) => [name]));
    case "list_namespace_tables":
      return answered(["table"], async (within) => (await listTables(within, command.namespace)).map((name) => [name]));
    case "describe":
      return describePlan(send, command.table);
  }
}

export async function runStatement(input: RunInput): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  const { statement, page, run, readOnly } = input;
  try {
    const command = readCommand(statement);
    if ("refusal" in command) throw refusedBeforeSend(command.refusal);
    const refused = refuseWrite(command, readOnly);
    if (refused !== undefined) throw refusedBeforeSend(refused);
    const { result, notices } = await pagedRead({ ...input, text: statement, ...(await planOf(command, input)) });
    return {
      results: [result],
      warnings: notices.map((message) => ({ message })),
      pageApplied: !("unlimited" in page),
    };
  } catch (error) {
    // A read that began lets go of its run as it is closed.
    run.end();
    throw error;
  }
}
