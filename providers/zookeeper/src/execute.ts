/** One run of the editor's text: read, held against the connection's policy, and answered part by part. */
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import type { Reader } from "./client";
import { type EditorCommand, readCommand } from "./command";
import { refusedBeforeSend } from "./errors";
import { readLevel } from "./level";
import { pagedRead, type Reading, type Row } from "./pages";
import type { Positions } from "./positions";
import { COLUMNS, dataRow, LEVEL_COLUMNS, LEVEL_DATA_COLUMNS, statRow } from "./rows";
import type { Run } from "./runs";
import { accessCells, CUT, idOf, shownData } from "./values";
import { refuseWrite } from "./write-policy";
import { write } from "./writes";

const HASHES = "The hashes of the passwords are not shown.";

export interface RunInput {
  readonly reader: Reader;
  readonly positions: Positions;
  readonly run: Run;
  readonly readOnly: boolean;
  readonly statement: string;
  readonly page: PageBound;
}

/** The result of a command whose rows come with one answer. */
interface Answered {
  readonly rows: readonly Row[];
  readonly notices?: readonly string[];
}

async function answerOf(reader: Reader, command: Exclude<EditorCommand, { name: "ls" }>): Promise<Answered> {
  switch (command.name) {
    case "get": {
      const { data, stat } = await reader.read({ name: "getData", path: command.path });
      const shown = shownData(data);
      return { rows: [dataRow(command.path, shown, stat)], notices: shown.cut ? [CUT] : [] };
    }
    case "stat":
      return { rows: [statRow(command.path, await reader.read({ name: "exists", path: command.path }))] };
    case "getAcl": {
      const { access } = await reader.read({ name: "getAcl", path: command.path });
      const hashed = access.some(({ scheme }) => scheme === "digest");
      return { rows: access.map(accessCells), notices: hashed ? [HASHES] : [] };
    }
    case "getAllChildrenNumber":
      return { rows: [[command.path, await reader.read({ name: "count", path: command.path })]] };
    case "whoami":
      return { rows: (await reader.read({ name: "whoami" })).map((each) => [each.scheme, idOf(each)]) };
    default: {
      const { row, notices } = await write(reader, command);
      return { rows: [row], notices };
    }
  }
}

/** About what a row of a list or an identity takes in memory. */
const ROW_WEIGHT = 400;

function readingOf(command: EditorCommand): { readonly columns: readonly string[]; readonly first: Reading } {
  if (command.name === "ls") {
    return {
      columns: command.withData ? LEVEL_DATA_COLUMNS : LEVEL_COLUMNS,
      first: readLevel(command.path, command.withData),
    };
  }
  return {
    columns: COLUMNS[command.name],
    first: async (reader) => {
      const answered = await answerOf(reader, command);
      return { ...answered, next: undefined, weight: answered.rows.length * ROW_WEIGHT };
    },
  };
}

export async function runStatement(input: RunInput): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  const { statement, page, run, readOnly } = input;
  try {
    const command = readCommand(statement);
    if ("refusal" in command) throw refusedBeforeSend(command.refusal);
    const refused = refuseWrite(command, readOnly);
    if (refused !== undefined) throw refusedBeforeSend(refused);
    const { result, notices } = await pagedRead({ ...input, text: statement, ...readingOf(command) });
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
