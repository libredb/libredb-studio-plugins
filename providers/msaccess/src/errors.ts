/**
 * The package's failures, each carrying the contract kind Studio answers it as, and every sentence that tells one. No
 * sentence holds the path, the password, a word the user typed, a text of the file or a text of the library.
 */
import { type ProviderErrorKind, providerError } from "@libredb/provider-sdk/errors";
import { type Limits, ROW_BYTES } from "./limits";
import type { Failure, FailureCode, ValueRule } from "./messages";

/** The contract kinds the package raises. */
export type MsaccessErrorKind = Extract<
  ProviderErrorKind,
  | "config"
  | "connection"
  | "authentication"
  | "query"
  | "refused-before-send"
  | "byte-budget-refusal"
  | "timeout"
  | "cancelled"
>;

/** A failure of this package. */
export class MsaccessError extends Error {
  constructor(
    readonly kind: MsaccessErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "MsaccessError";
  }
}

export function configError(message: string): MsaccessError {
  return new MsaccessError("config", message);
}

/** A request refused before the file is opened. */
export function refusedBeforeSend(message: string): MsaccessError {
  return new MsaccessError("refused-before-send", `${message} Nothing was read.`);
}

export function connectionError(message: string): MsaccessError {
  return new MsaccessError("connection", message);
}

export const cancelled = (): MsaccessError => new MsaccessError("cancelled", "The read was cancelled.");

export const noTurn = (): MsaccessError =>
  new MsaccessError("timeout", "Two other reads of Access files were running all the time. Run it again.");

/** What a request is, for the sentence that tells its time is over. */
export type Work = "read" | "look";

export function outOfTime(work: Work, ms: number): MsaccessError {
  const seconds = Math.max(0.1, Math.round(ms / 100) / 10);
  const time = `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  return new MsaccessError(
    "timeout",
    work === "read"
      ? `The read took longer than ${time} and was ended. Name fewer columns, or put the condition on a text or whole number column.`
      : `Reading the file took longer than ${time} and was ended.`,
  );
}

export function outOfMemory({ heapMiB, residentMiB }: Pick<Limits, "heapMiB" | "residentMiB">): MsaccessError {
  return new MsaccessError(
    "query",
    `Reading this took more memory than one read may use, a heap of ${heapMiB} MiB and ${residentMiB} MiB in all, so it was ended. The file may be damaged.`,
  );
}

/** What a condition takes, by the rule it broke. */
const TAKES: Readonly<Record<ValueRule, string>> = {
  number: "A number column takes a number, such as 12 or 0.5.",
  exact:
    'A Currency, Decimal or Large Number column takes a whole number, or its digits between quotes, such as "12.50".',
  boolean: "A Yes/No column takes true or false.",
  date: 'A date column takes a text such as "2026-01-31" or "2026-01-31T10:00:00".',
  guid: "A Replication ID column takes its 32 hexadecimal digits with their hyphens between quotes.",
  text: "A text column takes a text.",
  binary: "A binary column takes null alone.",
  order: "lt, lte, gt and gte are for numbers and dates.",
  contains: "contains is for text columns, and takes a text.",
};

const SENTENCES: Readonly<Record<Exclude<FailureCode, "wrong-value">, readonly [MsaccessErrorKind, string]>> = {
  "password-missing": ["authentication", "This file has a password. Put it under Database password."],
  "password-wrong": ["authentication", "The database password is not the one of this file."],
  "password-unneeded": ["authentication", "This file has no password. Clear Database password."],
  encryption: ["connection", "This file is encrypted in a way this package does not read."],
  "no-table": [
    "query",
    "This file has no table of that name. Look at the tree for the names; upper and lower case differ here.",
  ],
  "system-table": ["query", "System tables are not read."],
  "linked-table": ["query", "This table is a link to another file or server, and links are not opened."],
  "no-link": ["query", "This file has no linked table of that name. Refresh the tree."],
  "no-column": [
    "query",
    "The table has no column of one of these names, or it cannot be read in this version. The tree shows the columns.",
  ],
  "nothing-to-read": ["query", "This table has no column that can be read in this version."],
  "row-too-large": [
    "byte-budget-refusal",
    `One row is larger than ${ROW_BYTES / 1024 / 1024} MiB. Name the columns to read, without the long ones.`,
  ],
  "column-type": ["query", "This table has a column of a type this package does not know, so it cannot be read."],
  changed: ["query", "The file was changed while it was read. Run it again."],
  damaged: [
    "query",
    "The file is damaged at the place that was read, or of a form this package does not know. Compact and Repair in Access may help.",
  ],
};

/** A reader's failure as the package's own, or undefined for an answer that is none this module knows. */
export function readerFailure({ error, takes }: Partial<Failure>): MsaccessError | undefined {
  if (error === "wrong-value") {
    if (takes === undefined || !Object.hasOwn(TAKES, takes)) return undefined;
    return new MsaccessError("query", `A condition does not fit the type of its column. ${TAKES[takes]}`);
  }
  if (error === undefined || !Object.hasOwn(SENTENCES, error)) return undefined;
  return new MsaccessError(...SENTENCES[error]);
}

/**
 * A failure as the record throws it: the package's own as the SDK's error of its kind, with the own failure as its
 * cause, and anything else, a defect of the package, as itself.
 */
export function toThrown(error: unknown): unknown {
  if (!(error instanceof MsaccessError)) return error;
  const thrown = providerError(error.kind, {
    message: error.message,
    ...(error.kind === "refused-before-send" ? { outcome: "not-sent" as const } : {}),
  });
  Object.defineProperty(thrown, "cause", { value: error, writable: true, enumerable: false, configurable: true });
  return thrown;
}
