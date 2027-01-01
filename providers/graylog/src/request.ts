/**
 * The editor's text as a request: messages over a range, or figures over its groups, its steps or both. The lines at
 * its top that begin with `#` are taken off, since Graylog's own language has no comment and would search their words;
 * the rest goes to the server as it was typed.
 */
import type { Figure } from "./figures";
import { type Direction, readRangeLine, type Refusal } from "./range-line";
import type { Scope } from "./search";
import { nowMillis } from "./times";

interface Asked extends Scope {
  readonly limit?: number;
  /** Whether the first line says where the range begins or ends. */
  readonly rangeStated: boolean;
}

interface FiguresOf extends Asked {
  /** The fields to group by; none for one group of all. */
  readonly groups: readonly string[];
  readonly metrics: readonly Figure[];
}

export type GraylogRequest =
  | (Asked & { readonly form: "messages"; readonly direction: Direction })
  | (FiguresOf & { readonly form: "groups" })
  | (FiguresOf & {
      readonly form: "steps";
      /** The step as the server writes it, and the most of them the range touches. */
      readonly step: string;
      readonly steps: number;
    });

/** The form of one kind of request. */
export type RequestOf<Form extends GraylogRequest["form"]> = Extract<GraylogRequest, { readonly form: Form }>;

const MAX_BYTES = 16_384;
const HOUR_MS = 3_600_000;
const MAX_STEPS = 10_000;

const LATER_COMMENT =
  "Graylog's language has no comment, so the line that begins with # would be searched as words. Put it at the top, or in quotes.";

const refused = (sentence: string): Refusal => ({ refusal: `${sentence} Nothing was sent.` });

interface Parts {
  /** The words behind the `#` of the first line that has any. */
  readonly words: readonly string[];
  readonly query: string;
  /** Whether a line of the query begins with `#`. */
  readonly commentLeft: boolean;
}

/** `text` as the lines at its top, which are blank or begin with `#`, and the query below them. */
function partsOf(text: string): Parts {
  const lines = text.replace(/^\ufeff/, "").split("\n");
  const isComment = (line: string) => line.trimStart().startsWith("#");
  const first = lines.findIndex((line) => line.trim() !== "" && !isComment(line));
  const top = first === -1 ? lines : lines.slice(0, first);
  const rest = first === -1 ? [] : lines.slice(first);
  const words = top.map((line) =>
    line
      .trim()
      .slice(1)
      .split(/\s+/)
      .filter((word) => word !== ""),
  );
  return {
    words: words.find((each) => each.length > 0) ?? [],
    query: rest.join("\n").trim(),
    commentLeft: rest.some(isComment),
  };
}

export function readRequest(text: string, now: number = nowMillis()): GraylogRequest | Refusal {
  const { words, query: written, commentLeft } = partsOf(text);
  const line = readRangeLine(words);
  if (line !== undefined && "refusal" in line) return line;
  if (commentLeft) return refused(LATER_COMMENT);
  if (written === "" && line === undefined) return refused("There is no query to run.");
  if (Buffer.byteLength(written, "utf8") > MAX_BYTES) {
    return refused(`The query is longer than ${MAX_BYTES.toLocaleString("en-US")} bytes.`);
  }
  const { since, from, to, limit, direction, step, streams = [], groups = [], metrics } = line ?? {};

  const end = to ?? now;
  const start = Math.max(0, from ?? end - (since ?? HOUR_MS));
  if (start >= end) {
    return refused(from === undefined ? "to must be after 1970-01-01T00:00:00Z." : "from must be before to.");
  }
  const asked: Asked = {
    query: written === "" ? "*" : written,
    start,
    end,
    streams,
    ...(limit === undefined ? {} : { limit }),
    rangeStated: since !== undefined || from !== undefined || to !== undefined,
  };
  if (groups.length === 0 && metrics === undefined && step === undefined) {
    return { form: "messages", ...asked, direction: direction ?? "backward" };
  }
  if (direction !== undefined) return refused("direction orders messages, and this asks for figures.");
  const figures = { ...asked, groups, metrics: metrics ?? [{ text: "count", type: "count" as const }] };
  if (step === undefined) return { form: "groups", ...figures };
  // A range touches one step more than it holds, since a step begins where the clock's own does.
  const steps = Math.ceil((end - start) / step.ms) + 1;
  if (steps > MAX_STEPS + 1) {
    return refused("step makes more than 10,000 rows in this range: write a longer one.");
  }
  return { form: "steps", ...figures, step: step.text, steps };
}
