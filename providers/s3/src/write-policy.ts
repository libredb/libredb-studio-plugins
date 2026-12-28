/**
 * Whether a connection may write, decided on the server before anything is sent.
 *
 * Pure. Studio writes to object storage only through the console's write commands (`S3_WRITE_KINDS`) and by putting a
 * file into a bucket (`upload.ts`), and only where the connection's Writes field is `allow` and nothing holds the
 * connection read-only: its own read-only mode, a seed's, or the agent's execution profile. The parser asks
 * `refuseWrite` the moment it has read which command the text names, before it reads a flag or a path, so a connection
 * that may not write is told so whatever follows the command, and an upload asks it first of all in each of its
 * actions. The session asks `mayWrite` when it opens: where the answer is no, it holds no write client, and its transport is built
 * with no method that writes, so a write this gate missed would have nothing to be sent with.
 *
 * The confirmation reader asks it too, where Studio tells it the connection, so a write is refused in place of being
 * asked about. With no connection there is nothing to refuse by, and the record reads the text again with the
 * connection before it runs.
 */
import type { S3ConnectionOptions, S3ReadOnlySource } from "./connection-options";

/** The commands that change something on the server, in the command table's order. */
export const S3_WRITE_KINDS = Object.freeze([
  "rm",
  "cp",
  "mb",
  "rb",
  "delete-object",
  "copy-object",
  "put-object-tagging",
  "abort-multipart-upload",
] as const);

export type S3WriteKind = (typeof S3_WRITE_KINDS)[number];

export const isS3Write = (operation: string): operation is S3WriteKind =>
  (S3_WRITE_KINDS as readonly string[]).includes(operation);

/** What a refusal calls a file put into a bucket, which no command names. */
export const S3_UPLOAD = "An upload";

/** What a connection says of writes; both absent with no connection. */
export interface S3WriteStance {
  /** Whether the Writes field allows them. */
  readonly writes?: boolean;
  /** What holds the connection read-only. */
  readonly readOnly?: S3ReadOnlySource;
}

const READ_ONLY: Readonly<Record<S3ReadOnlySource, string>> = Object.freeze({
  connection: "this connection is read-only: turn off Read-only in its settings to write",
  seed: "this connection is read-only (set in the operator's seed file)",
  "execution-profile": "this run opens the connection read-only (agent execution profile)",
});

/** The refusal of a write command or an upload on this connection, or undefined where it may go on to its next check. */
export function refuseWrite(
  what: S3WriteKind | typeof S3_UPLOAD,
  { writes, readOnly }: S3WriteStance,
): string | undefined {
  if (writes === false)
    return `${what} writes, and this connection allows no writes: Studio writes to object storage only where Writes is Allowed on the connection. Nothing was sent.`;
  return readOnly === undefined ? undefined : `${what} writes, and ${READ_ONLY[readOnly]}. Nothing was sent.`;
}

/** Whether a session of this connection may be handed anything that writes. */
export const mayWrite = ({ writes, readOnly }: S3ConnectionOptions): boolean => writes && readOnly === undefined;
