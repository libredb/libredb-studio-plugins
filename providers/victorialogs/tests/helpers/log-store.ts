/**
 * Lines in memory, read as VictoriaLogs reads them: what stands in `[start, end)`, ordered by time and by nothing else,
 * cut at the limit without a word. Which lines of the last nanosecond a cut answer holds is not fixed, so the store
 * takes them by a generator of its own, and a reader that passes here passes with any.
 */
import type { Send } from "../../src/client";
import { VictoriaLogsError } from "../../src/errors";
import { refusalOf } from "../../src/refusals";
import type { ApiRequest } from "../../src/routes";
import { isoNanos, readServerTime } from "../../src/times";
import { answeredLines } from "./scripted";

export interface StoredLine {
  readonly ns: bigint;
  readonly line: string;
  readonly fields?: Readonly<Record<string, string>>;
}

export interface LogStore {
  /** The lines; a test may add some between two requests. */
  readonly lines: StoredLine[];
  readonly send: Send;
  readonly requests: ApiRequest[];
  /** The number of lines each request so far asked for. */
  limits(): number[];
}

export interface StoreLimits {
  /** The most bytes an answer may hold before it is stopped here. */
  readonly bytes?: number;
  /** The most bytes of lines the server has memory for. */
  readonly memory?: number;
  /** Whether a part of the storage did not answer. */
  readonly partial?: boolean;
  /** What the choice among the lines of one nanosecond begins with, or "fixed" for the same choice each time. */
  readonly seed?: number | "fixed";
}

/** A generator of numbers from 0 to 1, the same ones for the same seed. */
export function randomOf(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
}

const PART = /(?:\n\| format "<_time>" as _time)?\n\| sort by \(_time( desc, _stream_id)?\)( desc)? limit ([0-9]+)$/;
/** The pipe that keeps the lines of a page where the request keeps the range of the run. */
const PAGE = /\n\| filter(?: _time:>=(\S+))?(?: _time:<(\S+))?(?=\n\| (?:format|sort) )/;

/** The order and the number of lines a request asks for. */
export function askedOf({ params }: ApiRequest): { readonly backward: boolean; readonly limit: number } {
  const [, inside, desc, limit] = PART.exec(params?.query ?? "") ?? [];
  if (limit === undefined) throw new Error(`no part of lines is asked for: ${params?.query}`);
  return { backward: inside !== undefined || desc !== undefined, limit: Number(limit) };
}

/** The one query inside of a query the store knows: the lines of each user that has a line "error". */
export const INNER = "user:in(error | fields user)";

const MANY_REQUESTS = 20_000;
const NO_MEMORY =
  "cannot execute query [_time:5m | sort by (_time) desc limit 9]: cannot calculate [sort by (_time) desc limit 9]: not enough memory: the running queries may use up to 60MB together; possible solutions: retry the query later";

export function logStore(
  lines: readonly StoredLine[],
  { bytes = Number.POSITIVE_INFINITY, memory = Number.POSITIVE_INFINITY, partial, seed = 1 }: StoreLimits = {},
): LogStore {
  const requests: ApiRequest[] = [];
  const stored = [...lines];
  const random = seed === "fixed" ? () => 0 : randomOf(seed);
  return {
    lines: stored,
    requests,
    limits: () => requests.map((request) => askedOf(request).limit),
    async send(request) {
      // A read that goes on at the place it stands at would never end.
      if (requests.length >= MANY_REQUESTS) throw new Error("the read has no end");
      requests.push(request);
      const { backward, limit } = askedOf(request);
      const { start, end, query = "" } = request.params ?? {};
      const [, pageStart, pageEnd] = PAGE.exec(query) ?? [];
      const [from, to, pageFrom, pageTo] = [start, end, pageStart, pageEnd].map((time) =>
        time === undefined ? undefined : readServerTime(time),
      );
      const inside = ({ ns }: StoredLine, least?: bigint, most?: bigint) =>
        (least === undefined || ns >= least) && (most === undefined || ns < most);
      const asked = stored.filter((each) => inside(each, from, to));
      // As the server does, a query inside of the query reads the range of the request too.
      const users = new Set(asked.filter(({ line }) => line === "error").map(({ fields }) => fields?.user));
      const cut = asked
        .filter((each) => inside(each, pageFrom, pageTo) && (!query.includes(INNER) || users.has(each.fields?.user)))
        .map((each) => ({ each, place: random() }))
        .sort((a, b) => (a.each.ns === b.each.ns ? a.place - b.place : a.each.ns < b.each.ns === backward ? 1 : -1))
        .slice(0, limit)
        .map(({ each: { ns, line, fields } }) => ({
          ...(line === "" ? {} : { _msg: line }),
          _time: isoNanos(ns).replace(/\.?0+Z$/, "Z"),
          _stream: '{app="shop"}',
          ...fields,
        }));
      const answer = answeredLines(cut, partial);
      if (answer.bytes > memory)
        throw refusalOf(
          { status: 400, contentType: "text/plain", text: NO_MEMORY },
          { request, basePath: "", secretForms: [] },
        );
      if (answer.bytes > bytes)
        throw new VictoriaLogsError("byte-budget-refusal", "The answer is larger than it may be.");
      return answer;
    },
  };
}
