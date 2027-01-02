/**
 * The comment that stands in front of every statement of the editor. Its name is new for each run, so the server's list
 * of running statements tells which one a cancel is for.
 */
import { randomBytes } from "node:crypto";

export const newMark = (): string => `/* libredb-${randomBytes(8).toString("hex")} */ `;

const MARK = /^\/\* libredb-[0-9a-f]{16} \*\/ /;

/** `text` without the mark of this package, which the user did not write. */
export const withoutMark = (text: string): string => text.replace(MARK, "");

/**
 * What asks for the ids of the running statement `mark` stands in front of. The mark can be read in the server's list
 * and sent again, and a superuser sees the statements of everybody, so only those of the connection's user are asked for.
 */
export const lookupOf = (mark: string): readonly [sql: string, args: readonly string[]] => [
  "SELECT id FROM sys.jobs WHERE stmt LIKE ? AND username = current_user",
  [`${mark.trimEnd()}%`],
];
