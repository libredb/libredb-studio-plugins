/** One run of the editor's text: read, held against the connection's policy, and answered part by part. */
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import { checksIn, entriesIn, instancesIn, isThere, nodesIn, servicesIn, textsIn } from "./answers";
import type { Answer, Send, Whole } from "./client";
import { type EditorCommand, readCommand } from "./command";
import { ConsulError, isTooLarge, refusedBeforeSend } from "./errors";
import { CUT, LEADING_SLASH, NO_NODE, NO_SERVICE, STALE, wholeNotice } from "./notices";
import { pagedRead, type Reading, type Row } from "./pages";
import type { Positions } from "./positions";
import { readKeys, readNames, ROW_WEIGHT } from "./read-keys";
import type { ConsulRequest } from "./requests";
import {
  CHECK_COLUMNS,
  checkRow,
  DATACENTER_COLUMNS,
  DELETE_COLUMNS,
  DELETE_TREE_COLUMNS,
  INSTANCE_COLUMNS,
  instanceRow,
  NAME_COLUMNS,
  NODE_COLUMNS,
  nodeRow,
  PUT_COLUMNS,
  SERVICE_COLUMNS,
  VALUE_COLUMNS,
  valueRow,
} from "./rows";
import type { Run } from "./runs";
import { shownName } from "./shown";
import { bytesOf, shownData } from "./values";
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
  /** What is known before anything is read. */
  readonly notices?: readonly string[];
}

/** A result whose rows come with one answer. */
function answered(columns: readonly string[], read: (send: Send) => Promise<Listed>): Plan {
  return {
    columns,
    first: async (send) => {
      const { rows, notices, whole = "yes", weight = ROW_WEIGHT } = await read(send);
      return { rows, notices, next: undefined, whole, weight };
    },
  };
}

interface Listed {
  readonly rows: readonly Row[];
  readonly notices: readonly string[];
  readonly whole?: Whole;
  readonly weight?: number;
}

/** A list of the catalog or of the checks. `none` is told with an empty one. */
function listed(
  columns: readonly string[],
  request: ConsulRequest,
  rowsOf: (body: Answer["body"]) => readonly Row[],
  none?: string,
): Plan {
  return answered(columns, async (send) => {
    const { body, whole, bytes } = await send(request);
    const rows = rowsOf(body);
    const notices = [...wholeNotice(whole), ...(rows.length === 0 && none !== undefined ? [none] : [])];
    return { rows, notices, whole, weight: rows.length * ROW_WEIGHT + 2 * bytes };
  });
}

async function readOne(
  send: Send,
  { key, base64, stale }: { readonly key: string; readonly base64: boolean; readonly stale: boolean },
): Promise<Listed> {
  const { body } = await send({ name: "read", keys: [key], stale }).catch((error: unknown) => {
    if (!isTooLarge(error)) throw error;
    const sentence = `The value of ${shownName(key)} is larger than 32 MiB, the most one request may take.`;
    throw new ConsulError("byte-budget-refusal", sentence);
  });
  const entry = entriesIn(body).find((each) => each.key === key);
  if (entry === undefined) throw new ConsulError("permission", `This token may not read the key ${shownName(key)}.`);
  if (!isThere(entry)) {
    const none = `The key ${shownName(key)} does not exist.`;
    return { rows: [], notices: key.startsWith("/") ? [none, LEADING_SLASH] : [none] };
  }
  const shown = shownData(bytesOf(entry.value), base64);
  return { rows: [valueRow(entry, shown)], notices: shown.cut ? [CUT] : [] };
}

/** The rest of what `command` reads or writes, by its name. */
function planOf(command: EditorCommand, stop: AbortSignal): Plan {
  switch (command.name) {
    case "kv get": {
      if (command.form === "key") return answered(VALUE_COLUMNS, (send) => readOne(send, command));
      if (command.form === "keys") return { columns: NAME_COLUMNS, first: readNames(command) };
      const { prefix } = command;
      const name = shownName(prefix);
      return {
        columns: VALUE_COLUMNS,
        first: readKeys(command),
        notices:
          prefix === "" || prefix.endsWith("/")
            ? []
            : [`Every key that begins with ${name} is read, not only those below ${name}/.`],
      };
    }
    case "kv put":
    case "kv delete": {
      const tree = command.name === "kv delete" && command.form === "recurse";
      const columns = command.name === "kv put" ? PUT_COLUMNS : tree ? DELETE_TREE_COLUMNS : DELETE_COLUMNS;
      return answered(columns, async (send) => {
        const { row, notices } = await write(send, command, stop);
        return { rows: [row], notices };
      });
    }
    case "catalog datacenters":
      return listed(DATACENTER_COLUMNS, { name: "datacenters" }, (body) => textsIn(body).map((name) => [name]));
    case "catalog nodes":
      return listed(NODE_COLUMNS, { name: "nodes", stale: command.stale }, (body) => nodesIn(body).map(nodeRow));
    case "catalog services":
      return listed(SERVICE_COLUMNS, { name: "services", stale: command.stale }, servicesIn);
    case "health service": {
      const { service, stale } = command;
      const request = { name: "healthService", service, stale } as const;
      return listed(INSTANCE_COLUMNS, request, (body) => instancesIn(body).map(instanceRow), NO_SERVICE);
    }
    case "health checks": {
      const { service, stale } = command;
      const request = { name: "healthChecks", service, stale } as const;
      return listed(CHECK_COLUMNS, request, (body) => checksIn(body).map(checkRow), NO_SERVICE);
    }
    case "health node": {
      const { node, stale } = command;
      const request = { name: "healthNode", node, stale } as const;
      return listed(CHECK_COLUMNS, request, (body) => checksIn(body).map(checkRow), NO_NODE);
    }
    case "health state": {
      const { state, stale } = command;
      return listed(CHECK_COLUMNS, { name: "healthState", state, stale }, (body) => checksIn(body).map(checkRow));
    }
  }
}

export async function runStatement(input: RunInput): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  const { statement, page, run, readOnly, stop } = input;
  try {
    const command = readCommand(statement);
    if ("refusal" in command) throw new ConsulError("refused-before-send", command.refusal);
    const refused = refuseWrite(command, readOnly);
    if (refused !== undefined) throw refusedBeforeSend(refused);
    const { columns, first, notices: known = [] } = planOf(command, stop);
    const { result, notices } = await pagedRead({ ...input, text: statement, columns, first });
    const stale = "stale" in command && command.stale ? [STALE] : [];
    return {
      results: [result],
      warnings: [...known, ...notices, ...stale].map((message) => ({ message })),
      pageApplied: !("unlimited" in page),
    };
  } catch (error) {
    // A read that began lets go of its run as it is closed.
    run.end();
    throw error;
  }
}
