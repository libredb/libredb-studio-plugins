/**
 * The comment that stands in front of every statement of the editor. Its name is new for each run, so the server's list
 * of running statements tells which one a cancel is for.
 */
import { randomBytes } from "node:crypto";

const MARK = /^\/\* libredb-[0-9a-f]{16} \*\/ /;

export const newMark = (): string => `/* libredb-${randomBytes(8).toString("hex")} */ `;

/** The statement that answers the ids of the running statement `mark` stands in front of. */
export const lookupOf = (mark: string): string =>
  `SELECT query_id FROM query_activity() WHERE query LIKE '${mark.trimEnd()}%'`;

/** `text` without the mark of a run, whoever runs it. */
export const withoutMark = (text: string): string => text.replace(MARK, "");
