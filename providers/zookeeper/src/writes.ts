/**
 * The four commands that write, each as one request that is sent once. What became of a write that was stopped, or
 * whose connection ended, is told by the client (client.ts); nothing here asks again.
 */
import type { Reader } from "./client";
import type { EditorCommand } from "./command";
import type { Row } from "./pages";
import type { NodeWrite } from "./requests";
import { hexOf } from "./values";

export type WriteCommand = Extract<EditorCommand, { readonly name: "create" | "set" | "delete" | "setAcl" }>;

const OPEN_TO_ALL = "Everyone who reaches the server can read, change and delete this node: no access list was given.";

type CreateCommand = Extract<WriteCommand, { readonly name: "create" }>;

function creation({ path, data, access, sequential, container, ttlMs }: CreateCommand): NodeWrite & {
  readonly name: "create" | "createContainer" | "createTtl";
} {
  const node = { path, data, access };
  if (container) return { ...node, name: "createContainer" };
  if (ttlMs !== undefined) return { ...node, name: "createTtl", sequential, ttlMs };
  return { ...node, name: "create", sequential };
}

export interface Written {
  readonly row: Row;
  readonly notices: readonly string[];
}

export async function write(reader: Reader, command: WriteCommand): Promise<Written> {
  const { path } = command;
  switch (command.name) {
    case "create": {
      const made = await reader.write(creation(command));
      const row = [made.path, hexOf(made.stat.czxid), made.stat.version];
      return { row, notices: command.openToAll ? [OPEN_TO_ALL] : [] };
    }
    case "set": {
      const { data, version } = command;
      const stat = await reader.write({ name: "setData", path, data, version });
      return { row: [path, hexOf(stat.mzxid), stat.version, stat.dataLength], notices: [] };
    }
    case "delete":
      await reader.write({ name: "delete", path, version: command.version });
      return { row: [path, true], notices: [] };
    case "setAcl": {
      const stat = await reader.write({ name: "setAcl", path, access: command.access, version: command.version });
      return { row: [path, stat.aversion], notices: [] };
    }
  }
}
