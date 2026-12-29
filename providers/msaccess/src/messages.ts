/**
 * What Studio's process and the reader say to each other: one JSON object for each line, a request and its answer in
 * turn. The rows of an answer are in the SDK's value codec. A failure is a code, and for one of them the name of a rule:
 * no text of the file and none of the library stands in one.
 */

/** The types of the columns that are listed and not read. */
export const CALCULATED = "Calculated";
export const COMPLEX = "Attachment or several values";

/** What a cell that could not be read is answered as, which is what Access shows in one. */
export const UNREAD = "#Error";

/** The exit code of a reader that found its own time over. */
export const OUT_OF_TIME_CODE = 3;
/** The exit code of a reader that found its own memory over the limit. */
export const OUT_OF_MEMORY_CODE = 4;

/** Why a reader did not answer what it was asked. */
export type FailureCode =
  | "password-missing"
  | "password-wrong"
  | "password-unneeded"
  | "encryption"
  | "no-table"
  | "system-table"
  | "linked-table"
  | "no-link"
  | "no-column"
  | "nothing-to-read"
  | "wrong-value"
  | "row-too-large"
  | "column-type"
  | "changed"
  | "damaged";

/** What a condition on a column takes. */
export type ValueRule = "number" | "exact" | "boolean" | "date" | "guid" | "text" | "binary" | "order" | "contains";

export interface Failure {
  readonly error: FailureCode;
  readonly takes?: ValueRule;
}

export type Operator = "eq" | "ne" | "lt" | "lte" | "gt" | "gte" | "contains";
export type Literal = string | number | boolean | null;

/** One test of one column. The tests of a request are joined by "and". */
export interface Condition {
  readonly column: string;
  readonly operator: Operator;
  readonly value: Literal;
}

export interface ReadColumn {
  readonly name: string;
  readonly type: string;
}

export interface TableEntry {
  readonly name: string;
  /** The number the table's definition holds, left out where the definition cannot be read. */
  readonly rows?: number;
}

export interface DescribedColumn extends ReadColumn {
  readonly nullable: boolean;
  readonly readable: boolean;
}

export interface Reference {
  readonly column: string;
  readonly table: string;
  readonly referenced: string;
}

export interface Description {
  readonly name: string;
  readonly columns: readonly DescribedColumn[];
  readonly references: readonly Reference[];
}

/** The rows of one answer, each cell in the SDK's value codec. */
export interface Rows {
  readonly rows: unknown;
  /** Whether no row follows within what was asked for. */
  readonly done: boolean;
  /** Whether the table holds no further row that was asked for. */
  readonly whole: boolean;
  /** The cells of these rows that could not be read. */
  readonly unread: number;
  /** The cells of conditions that could not be read since the last answer. */
  readonly unmatched: number;
}

/** Each request a reader takes, with its answer. */
export interface Exchanges {
  readonly open: { readonly asks: object; readonly answers: { readonly tables: number; readonly linked: number } };
  readonly tables: {
    readonly asks: object;
    readonly answers: {
      readonly tables: readonly TableEntry[];
      readonly tableCount: number;
      readonly linked: readonly string[];
      readonly linkedCount: number;
    };
  };
  readonly describe: {
    /** The one table, or the most to describe of all. */
    readonly asks: { readonly table: string } | { readonly most: number };
    readonly answers: { readonly details: readonly Description[]; readonly left: number; readonly damaged: number };
  };
  readonly linked: {
    readonly asks: { readonly name: string };
    readonly answers: { readonly kind: "file" | "odbc"; readonly table: string | null };
  };
  readonly read: {
    readonly asks: {
      readonly table: string;
      readonly columns: readonly string[] | null;
      readonly where: readonly Condition[];
      readonly offset: number;
      readonly limit: number | null;
    };
    readonly answers: Rows & { readonly columns: readonly ReadColumn[]; readonly leftOut: readonly string[] };
  };
  readonly next: { readonly asks: object; readonly answers: Rows };
  readonly count: {
    readonly asks: { readonly table: string; readonly where: readonly Condition[] };
    readonly answers: { readonly count: number; readonly unmatched: number };
  };
}

export type Operation = keyof Exchanges;

/** What the first request of a reader holds beside its own members. */
export interface Preamble {
  readonly password?: string;
  /** The time the reader has from its first request on. */
  readonly withinMs: number;
  /** The resident memory the reader may take. */
  readonly residentMiB: number;
}

export type Asked<Op extends Operation> = { readonly op: Op } & Exchanges[Op]["asks"];
export type Answered<Op extends Operation> = Exchanges[Op]["answers"];
