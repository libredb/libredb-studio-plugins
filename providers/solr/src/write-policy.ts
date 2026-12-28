/**
 * Whether a connection may write, decided before a request is formed. Studio writes to Solr only through the editor, so
 * this one gate stands in front of every write: the run asks it before it touches the client, and the confirmation
 * reader where Studio tells it the connection.
 */
import type { EditorRequest } from "./request";

/** The refusal of a write on a read-only connection, or undefined where the request may be sent. */
export function refuseWrite({ operation, writes }: EditorRequest, readOnly: boolean): string | undefined {
  return writes && readOnly
    ? `${operation} writes, and this connection is read-only: turn off Read-only in its settings to write. Nothing was sent.`
    : undefined;
}
