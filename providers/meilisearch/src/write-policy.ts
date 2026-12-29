/**
 * Whether a connection may write, decided before a request is formed. Studio writes to Meilisearch only through the
 * editor, so this one gate stands in front of every write, and of the cancel of a task that a write began: the run asks
 * it before it touches the client, and the confirmation reader where Studio tells it the connection.
 */
import type { EditorRequest } from "./request";

/** The refusal of a write on a read-only connection, or undefined where the request may be sent. */
export function refuseWrite({ operation, writes }: EditorRequest, readOnly: boolean): string | undefined {
  return writes && readOnly ? `This connection is read-only, and ${operation} writes. Nothing was sent.` : undefined;
}
