/**
 * Whether a connection may write, decided before a request is formed. Studio writes to HBase only through the editor,
 * so this one gate stands in front of every write: the run asks it before it touches the client, and the confirmation
 * reader where Studio tells it the connection. The client has a gate of its own behind it (client.ts).
 */
import type { EditorCommand } from "./command";

/** The refusal of a write on a read-only connection, or undefined where the command may be sent. */
export function refuseWrite({ writes }: Pick<EditorCommand, "writes">, readOnly: boolean): string | undefined {
  return writes && readOnly
    ? "This connection is read-only: put and deleteall are refused. Nothing was sent."
    : undefined;
}
