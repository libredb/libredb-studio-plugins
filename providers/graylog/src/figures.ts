/**
 * The figures of the first line: a closed table of the server's own functions, each written as it is shown in the
 * head of its column.
 */
export const FUNCTIONS = [
  "count",
  "card",
  "min",
  "max",
  "avg",
  "sum",
  "sumofsquares",
  "stddev",
  "variance",
  "percentile",
  "latest",
] as const;

type FunctionName = (typeof FUNCTIONS)[number];

export interface Figure {
  /** As the first line writes it. */
  readonly text: string;
  readonly type: FunctionName;
  /** Left out for `count` alone, which counts messages. */
  readonly field?: string;
  /** Of a percentile. */
  readonly percentile?: number;
}

/** What a field is called in the first line: no blank, no comma, no colon and no equals sign, which end a name there. */
export const FIELD = /^[^\s,:=]{1,200}$/;
const PERCENTILE = /^(?:100|[0-9]{1,2}(?:\.[0-9]{1,6})?)$/;

const isFunction = (name: string): name is FunctionName => (FUNCTIONS as readonly string[]).includes(name);

/** The figure `text` writes, or undefined where it is none. */
export function readFigure(text: string): Figure | undefined {
  const [type = "", field, percentile, ...rest] = text.split(":");
  if (!isFunction(type) || rest.length > 0) return undefined;
  if (field === undefined) return type === "count" ? { text, type } : undefined;
  if (!FIELD.test(field)) return undefined;
  if (type !== "percentile") return percentile === undefined ? { text, type, field } : undefined;
  if (percentile === undefined || !PERCENTILE.test(percentile)) return undefined;
  return { text, type, field, percentile: Number(percentile) };
}
