/**
 * Answers of the query endpoint made from a number, each the same for the same one: every result type and none, series
 * with samples, histograms, both and neither, instants shared among them and not, labels in every form a server may
 * write them, more series than were asked for, notices and other members before and after `data`, `resultType` before
 * and after `result`, error envelopes, documents of the wrong shape, and bodies that are no JSON.
 */
export interface GeneratedAnswer {
  readonly status: number;
  readonly body: string;
}

/** Numbers from 0 to 1, the same ones for the same `seed` (mulberry32). */
export function numbersFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const VALUES = ["1", "0.5", "NaN", "+Inf", "-Inf", "1e-7", "", "-12345.678901234567", "0x10", "1.0"];
const LABEL_NAMES = [
  "__name__",
  "host",
  "job",
  "timestamp",
  "value",
  "__proto__",
  "constructor",
  "http.method",
  "\u0131l",
];
const LABEL_VALUES = ["a", "b", "", 'q"uo\\te', "sat\u0131r\n", "\u{1f9ed}", "values", "http://u:p@h:1/x?y=1", "]}],"];
const NOTICES = ["results truncated due to limit", "PromQL warning: \u0131", "another"];
const TIMES = [1_790_157_600, 1_790_157_600.123, 1_073_749_647.001, 1_790_157_615, 0, -1.5];

export function generatedAnswer(seed: number): GeneratedAnswer {
  const next = numbersFrom(seed);
  const chance = (probability: number): boolean => next() < probability;
  const upTo = (count: number): number => Math.floor(next() * count);
  const oneOf = <T>(items: readonly T[]): T => items[upTo(items.length)] as T;
  /** Something of the wrong shape in the place of `right`, seldom. */
  const orWrong = (right: string): string =>
    chance(0.002) ? oneOf(["null", "[]", "{}", "7", '"text"', '[1,"2",3]', "[1]", '["1","2"]', "[[]]"]) : right;
  /** Names of members are now and then written with an escape, which a parser reads as the same name. */
  const name = (text: string): string =>
    chance(0.01) ? `"\\u${text.charCodeAt(0).toString(16).padStart(4, "0")}${text.slice(1)}"` : JSON.stringify(text);
  const spaced = chance(0.1) ? " \n" : "";
  const object = (members: readonly (readonly [string, string])[]): string =>
    `{${members.map(([key, value]) => `${name(key)}:${spaced}${value}`).join(`${spaced},`)}}`;
  const list = (items: readonly string[]): string => `[${spaced}${items.join(`,${spaced}`)}]`;
  const shuffled = <T>(items: readonly T[]): T[] =>
    items
      .map((item) => ({ item, at: next() }))
      .sort((one, other) => one.at - other.at)
      .map(({ item }) => item);

  const sharesInstants = chance(0.5);
  const at = (series: number, point: number): number =>
    sharesInstants ? 1_790_157_600 + point * 15 : 1_790_157_600.001 + series / 1000 + point * 15;
  const histogram = (): string =>
    object([
      ["count", orWrong('"3"')],
      ["sum", '"1.5"'],
      ...(chance(0.7)
        ? [["buckets", list(Array.from({ length: upTo(4) }, () => orWrong('[0,"1","2","3"]')))] as const]
        : []),
    ]);
  const labels = (): string =>
    object(
      shuffled(LABEL_NAMES)
        .slice(0, upTo(5))
        .map((label) => [label, orWrong(JSON.stringify(oneOf(LABEL_VALUES)))]),
    );
  const pair = (time: number, value: string): string => orWrong(`[${spaced}${time},${value}]`);
  const points = upTo(12);
  const matrixEntry = (series: number): string => {
    const samples = Array.from({ length: chance(0.8) ? points : upTo(30) }, (_, point) =>
      pair(at(series, point), JSON.stringify(oneOf(VALUES))),
    );
    const histograms = Array.from({ length: upTo(4) }, (_, point) => pair(at(series, point + 5), histogram()));
    return object(
      shuffled([
        ["metric", orWrong(labels())],
        ...(chance(0.9) ? [["values", orWrong(list(samples))] as const] : []),
        ...(chance(0.2) ? [["histograms", orWrong(list(histograms))] as const] : []),
      ]),
    );
  };
  const vectorEntry = (): string =>
    object([
      ["metric", orWrong(labels())],
      ...(chance(0.99) ? [["value", pair(oneOf(TIMES), JSON.stringify(oneOf(VALUES)))] as const] : []),
      ...(chance(0.01) ? [["histogram", pair(oneOf(TIMES), histogram())] as const] : []),
    ]);
  const type = oneOf(["vector", "matrix", "matrix", "matrix", "scalar", "string", "streams"]);
  const count = chance(0.5) ? upTo(5) : upTo(20);
  const result =
    type === "matrix"
      ? list(Array.from({ length: count }, (_, series) => orWrong(matrixEntry(series))))
      : type === "vector"
        ? list(Array.from({ length: count }, () => orWrong(vectorEntry())))
        : pair(oneOf(TIMES), JSON.stringify(oneOf(VALUES)));
  const inOrder = <T>(items: readonly T[]): readonly T[] => (chance(0.6) ? items : shuffled(items));
  const data = object(
    inOrder([
      ["resultType", orWrong(JSON.stringify(type))],
      ["result", orWrong(result)],
      ...(chance(0.2) ? [["stats", '{"result":[1,2],"samples":{"values":[3]}}'] as const] : []),
      ...(chance(0.02) ? [["result", orWrong(result)] as const] : []),
    ]),
  );
  const notices = (): string => orWrong(list(Array.from({ length: upTo(3) }, () => JSON.stringify(oneOf(NOTICES)))));
  const fails = chance(0.05);
  const body = object(
    inOrder([
      ["status", orWrong(fails ? '"error"' : '"success"')],
      ...(chance(0.97) ? [["data", orWrong(data)] as const] : []),
      ...(fails ? [["errorType", orWrong('"execution"')] as const, ["error", orWrong('"it failed"')] as const] : []),
      ...(chance(0.3) ? [["warnings", notices()] as const] : []),
      ...(chance(0.2) ? [["infos", notices()] as const] : []),
      ...(chance(0.2) ? [["isPartial", "false"] as const] : []),
    ]),
  );
  const status = chance(0.9) ? 200 : oneOf([400, 401, 403, 422, 503]);
  if (chance(0.02)) return { status, body: 'unsupported path requested: "/api/v1/query"\n' };
  if (chance(0.05)) {
    // Cut short, or with one character that no longer belongs there.
    const cut = upTo(body.length);
    return {
      status,
      body: chance(0.5) ? body.slice(0, cut) : `${body.slice(0, cut)}${oneOf([...']},[{:"x'])}${body.slice(cut + 1)}`,
    };
  }
  return { status, body };
}
