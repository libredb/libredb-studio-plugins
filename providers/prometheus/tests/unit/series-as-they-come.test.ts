/**
 * A query's answer read series by series, with nothing kept past what its result shows (`http-transport.ts`,
 * `kept-series.ts`), against the same answer read in one part with every value kept, which leaves all the cutting to
 * the shaper: the rows, the fields, the notices with their numbers and every refusal have to be the same.
 *
 * The bounds are small ones, so a few series pass them. What the reading takes of memory is held by
 * tests/integration/large-answer.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { prometheusAgentResult } from "../../src/agent-read";
import { createHttpTransport, PATHS } from "../../src/http-transport";
import { type ShapeLimits, shapeQueryResult } from "../../src/results";
import type { OutboundRequest } from "../../src/send";
import {
  type PrometheusAnswer,
  type PrometheusQueryData,
  type PrometheusQueryOptions,
  PrometheusTransportError,
} from "../../src/transport";
import { type GeneratedAnswer, generatedAnswer, numbersFrom } from "../helpers/generated-answers";
import { inParts } from "../helpers/parts";

/** One query answered with `answer` in parts of `size` bytes. */
function queried(
  answer: GeneratedAnswer,
  size: number,
  options: Omit<PrometheusQueryOptions, "timeoutMs">,
): Promise<PrometheusAnswer<PrometheusQueryData>> {
  const transport = createHttpTransport({
    send: () => Promise.reject(new Error("a query is read in parts")),
    sendInParts: async (_request: OutboundRequest) => inParts({ contentType: "application/json", ...answer }, size),
    endpoint: { url: (pathname) => new URL(pathname, "http://prometheus.test:9090") },
    requestTimeoutMs: 1000,
    maxResponseBytes: 1_048_576,
  });
  return transport.query("up", { timeoutMs: 1000, ...options });
}

/** What the console shows of `answer`, or the refusal, as one text. */
async function shown(answer: GeneratedAnswer, size: number, limits: ShapeLimits, keepsAll: boolean): Promise<string> {
  const { seriesLimit, sampleBudget: cells, byteBudget: histogramBytes } = limits;
  try {
    const read = await queried(answer, size, {
      seriesLimit,
      ...(keepsAll ? {} : { shows: { cells, histogramBytes } }),
    });
    return JSON.stringify(shapeQueryResult(read, limits));
  } catch (error) {
    if (!(error instanceof PrometheusTransportError)) throw error;
    return `${error.category}: ${error.message}`;
  }
}

const MANY = { seriesLimit: 500, sampleBudget: 250_000, byteBudget: 16_777_216 } as const;

const success = (data: string): GeneratedAnswer => ({ status: 200, body: `{"status":"success","data":${data}}` });
/** A matrix of series named by `host`, each with samples at `instants` and `histograms` histogram points. */
const series = (host: string, instants: readonly number[], histograms = 0): string => {
  const points = Array.from({ length: histograms }, (_, at) => `[${at},{"count":"1","sum":"2"}]`);
  return `{"metric":{"host":"${host}"},"values":[${instants.map((at) => `[${at},"1"]`).join(",")}],"histograms":[${points.join(",")}]}`;
};
const matrix = (...entries: readonly string[]): GeneratedAnswer =>
  success(`{"resultType":"matrix","result":[${entries.join(",")}]}`);

describe("an answer read as it comes shows what the same one read whole does", () => {
  test("over generated answers of every type, bounds and parts of every size", async () => {
    const seen = { shown: 0, cut: 0, refused: 0 };
    for (let seed = 1; seed <= 6000; seed += 1) {
      const answer = generatedAnswer(seed);
      const next = numbersFrom(-seed);
      const oneOf = (numbers: readonly number[]): number => numbers[Math.floor(next() * numbers.length)] as number;
      const limits: ShapeLimits = {
        seriesLimit: oneOf([1, 3, 10, 500]),
        sampleBudget: oneOf([1, 20, 60, 200, 250_000]),
        byteBudget: oneOf([60, 300, 1000, 4000, 16_777_216]),
      };
      const size = oneOf([1, 2, 7, 61, 1000]);
      // oxlint-disable-next-line no-await-in-loop -- one answer at a time, so a difference names its seed.
      const whole = await shown(answer, answer.body.length + 1, limits, true);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect({ seed, limits, size, said: await shown(answer, size, limits, false) }).toEqual({
        seed,
        limits,
        size,
        said: whole,
      });
      seen[whole.startsWith("{") ? (whole.includes('"wasLimited":true') ? "cut" : "shown") : "refused"] += 1;
    }
    expect(Math.min(seen.shown, seen.cut, seen.refused)).toBeGreaterThan(1000);
  });
});

test("a series kept alone is named by the labels that tell it from the others, its metric first and the rest by name", async () => {
  const entry = (name: string, zone: string, host: string): string =>
    `{"metric":{"zone":"${zone}","__name__":"${name}","job":"x","host":"${host}"},"values":[[1,"1"]]}`;
  const answer = matrix(entry("up", "z1", "h1"), entry("down", "z2", "h2"));

  const said = JSON.parse(await shown(answer, 7, { ...MANY, seriesLimit: 1 }, false)) as { fields: string[] };

  expect(said.fields).toEqual(["timestamp", '{__name__="up",host="h1",zone="z1"}']);
});

describe("an agent's read of an answer as it comes says what the same one read whole does", () => {
  /** The agent's result, or the refusal, as one text. */
  async function agentSaid(
    answer: GeneratedAnswer,
    size: number,
    keepsAll: boolean,
    bounds: readonly number[],
    cells = 250_000,
  ) {
    const [maxResultRows, maxResultBytes] = bounds as [number, number];
    const shows = { cells, histogramBytes: Number.POSITIVE_INFINITY };
    try {
      const read = await queried(answer, size, { seriesLimit: maxResultRows, ...(keepsAll ? {} : { shows }) });
      return JSON.stringify(
        prometheusAgentResult(read, { statementTimeoutMs: 1000, maxResultRows, maxResultBytes }, 1),
      );
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return `${error.name}: ${error.message}`;
    }
  }

  test("its refusal counts the series and the points of those that were left out", async () => {
    const vector = Array.from({ length: 5 }, (_, at) => `{"metric":{"host":"${at}"},"value":[1,"2"]}`).join(",");
    const answers = [
      success(`{"resultType":"vector","result":[${vector}]}`),
      matrix(series("a", [1]), series("b", [1]), series("c", [1]), series("d", [1, 2], 1), series("e", [1])),
    ];

    const said = await Promise.all(answers.map((answer) => agentSaid(answer, 10, false, [3, 1000])));

    expect(said).toEqual(
      [5, 7].map((rows) => `RowBudgetRefusal: Read-only execution exceeded the row budget: ${rows} rows > 3 allowed`),
    );
  });

  test("a series that is let go for the grid's cells counts with its points in the row budget", async () => {
    const said = await agentSaid(matrix(series("a", [1, 2, 3, 4, 5])), 10, false, [3, 1000], 2);

    expect(said).toBe("RowBudgetRefusal: Read-only execution exceeded the row budget: 5 rows > 3 allowed");
  });

  test("over generated answers, with the number of rows and of bytes in each refusal", async () => {
    const seen = { rows: 0, bytes: 0 };
    for (let seed = 1; seed <= 3000; seed += 1) {
      const answer = generatedAnswer(seed);
      const next = numbersFrom(-seed);
      const bounds = [[1, 5, 30, 200][Math.floor(next() * 4)] as number, next() < 0.5 ? 1000 : 1_000_000];
      // oxlint-disable-next-line no-await-in-loop -- one answer at a time, so a difference names its seed.
      const whole = await agentSaid(answer, answer.body.length + 1, true, bounds);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect({ seed, bounds, said: await agentSaid(answer, 61, false, bounds) }).toEqual({ seed, bounds, said: whole });
      if (whole.includes("row budget")) seen.rows += 1;
      if (whole.includes("byte budget")) seen.bytes += 1;
    }
    expect(Math.min(seen.rows, seen.bytes)).toBeGreaterThan(50);
  });
});

describe("what is kept of an answer", () => {
  test("of the series that do not fit nothing but what the notices say", async () => {
    const answer = matrix(series("a", [1, 2]), series("b", [2, 3]), series("c", [3, 4, 5], 1), series("d", [9]));

    const { value } = await queried(answer, 20, { seriesLimit: 3, shows: { cells: 6, histogramBytes: 1000 } });

    if (value.shape !== "matrix") throw new Error("expected a matrix");
    expect(value.series.map(({ labels }) => labels)).toEqual([{ host: "a" }, { host: "b" }]);
    // Three instants of two series fit six cells exactly; with the third there are six, 0 among them, of three series.
    expect(value.left).toEqual({
      count: 2,
      points: 5,
      labelNames: ["host"],
      sharedLabels: {},
      grid: { series: 2, cells: 6, allCells: 18 },
    });
  });

  test("a series is kept up to the bound of the cells, and let go one past it", async () => {
    const keptWith = async (cells: number) => {
      const { value } = await queried(matrix(series("a", [1, 2, 3])), 20, {
        seriesLimit: 3,
        shows: { cells, histogramBytes: 1000 },
      });
      return value.shape === "matrix" ? value.series.map(({ samples }) => samples.length) : [];
    };

    expect(await keptWith(3)).toEqual([3]);
    expect(await keptWith(2)).toEqual([]);
  });

  test("a series of samples at one instant fills one cell, however many they are", async () => {
    const { value } = await queried(matrix(series("a", [7, 7, 7, 7])), 20, {
      seriesLimit: 3,
      shows: { cells: 1, histogramBytes: 1000 },
    });

    expect(value.shape === "matrix" && value.series.map(({ samples }) => [...samples].length)).toEqual([4]);
  });

  test("histogram points are kept up to the bound of their bytes, over all series, and let go one past it", async () => {
    // {"count":"1","sum":"2"} are 23 bytes in the place of a null's 4.
    const keptWith = async (histogramBytes: number) => {
      const { value } = await queried(matrix(series("a", [], 1), series("b", [], 2), series("c", [])), 20, {
        seriesLimit: 5,
        shows: { cells: 1000, histogramBytes },
      });
      return value.shape === "matrix" ? value.series.map(({ histograms }) => histograms.length) : [];
    };

    expect(await keptWith(57)).toEqual([1, 2, 0]);
    // The third would fit again, but what is kept is always the first series.
    expect(await keptWith(56)).toEqual([1]);
    expect(await keptWith(19)).toEqual([1]);
    expect(await keptWith(18)).toEqual([]);
  });

  test("where every value may be kept, only the series past the most shown are left out", async () => {
    const answer = matrix(series("a", [1]), series("b", [2]), series("c", [3, 4], 1));

    const { value } = await queried(answer, 20, { seriesLimit: 2 });

    if (value.shape !== "matrix") throw new Error("expected a matrix");
    expect(value.series).toHaveLength(2);
    expect(value.left).toEqual({ count: 1, points: 3, labelNames: ["host"], sharedLabels: { host: "c" } });
  });

  test("a vector of more series than were asked for keeps those, and its notice names them all", async () => {
    const entries = Array.from({ length: 2000 }, (_, at) => `{"metric":{"host":"${at}"},"value":[1,"${at}"]}`);
    const answer = success(`{"resultType":"vector","result":[${entries.join(",")}]}`);

    const read = await queried(answer, 1000, { seriesLimit: 500, shows: { cells: 1, histogramBytes: 1 } });

    expect(read.value.shape === "vector" && read.value.series.length).toBe(500);
    expect(shapeQueryResult(read, MANY).warnings[0]?.message).toContain("Showing the first 500 of 2,000 series.");
  });
});

describe("the members of an answer in another order", () => {
  test.each([
    ["resultType behind the series", `{"result":[${series("a", [1])}],"resultType":"matrix"}`],
    ["statistics before the series", `{"stats":{"result":[[1]]},"result":[${series("a", [1])}],"resultType":"matrix"}`],
    ["a name written with an escape", `{"resultType":"matrix","r\\u0065sult":[${series("a", [1])}]}`],
    ["a name that stands there twice", `{"resultType":"matrix","result":[7],"result":[${series("a", [1])}]}`],
  ])("%s", async (_name, data) => {
    for (const body of [
      `{"status":"success","isPartial":false,"data":${data},"warnings":["late"]}`,
      `{"warnings":["late"],"data":${data},"status":"success","isPartial":true}`,
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      const read = await queried({ status: 200, body }, 10, {
        seriesLimit: 5,
        shows: { cells: 10, histogramBytes: 10 },
      });
      expect(shapeQueryResult(read, MANY)).toEqual({
        rows: [{ timestamp: "1970-01-01T00:00:01.000Z", value: 1 }],
        fields: ["timestamp", "value"],
        warnings: [{ message: "late" }],
        wasLimited: false,
      });
    }
  });

  test.each([
    ["vector", `{"metric":{},"value":[1,"2"]}`],
    ["scalar", `1,"2"`],
    ["string", `1,"2"`],
  ])("a %s is told by its type wherever that stands", async (shape, result) => {
    for (const data of [
      `{"result":[${result}],"resultType":"${shape}"}`,
      `{"resultType":"${shape}","result":[${result}]}`,
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      expect((await queried(success(data), 5, { seriesLimit: 5 })).value.shape).toBe(shape as "vector");
    }
  });

  test.each(["values", "histograms"])("a series whose %s are no list is refused by that name", async (name) => {
    const said = await shown(matrix(`{"metric":{},"${name}":7}`), 10, MANY, false);

    expect(said).toContain(`expected a list at a matrix series' ${name}`);
  });

  test("of two lists of one name the last counts, also where it is empty", async () => {
    const data = `{"resultType":"matrix","result":[${series("a", [1])}],"result":[]}`;

    const { value } = await queried(success(data), 10, { seriesLimit: 5, shows: { cells: 10, histogramBytes: 10 } });

    expect(value).toEqual({ shape: "matrix", series: [] });
  });

  test("an error reported behind the series is the answer, not they", async () => {
    const body = `{"data":{"resultType":"matrix","result":[${series("a", [1])},7]},"errorType":"timeout","error":"too late","status":"error"}`;

    expect(await shown({ status: 200, body }, 10, MANY, false)).toBe("timeout: too late");
  });
});

describe("how the reading of an answer ends", () => {
  /** A query over parts that `read` hands out, with what became of the answer. */
  function reading(read: () => Promise<Buffer | null>) {
    const seen = { closed: 0 };
    const transport = createHttpTransport({
      send: () => Promise.reject(new Error("a query is read in parts")),
      sendInParts: async () => ({ status: 200, contentType: null, read, close: () => void (seen.closed += 1) }),
      endpoint: { url: (pathname) => new URL(pathname, "http://prometheus.test:9090") },
      requestTimeoutMs: 1000,
      maxResponseBytes: 1_048_576,
    });
    return { seen, query: () => transport.query("up", { timeoutMs: 1000, seriesLimit: 5 }) };
  }

  test("a failure between two parts is the query's, never the series that came before it", async () => {
    const parts = [Buffer.from(matrix(series("a", [1])).body.slice(0, -4))];
    const { seen, query } = reading(() => {
      const part = parts.shift();
      return part === undefined ? Promise.reject(new Error("the connection ended")) : Promise.resolve(part);
    });

    await expect(query()).rejects.toThrow("the connection ended");
    expect(seen.closed).toBe(1);
  });

  test("a body that is no JSON is taken to its end and named by its path and status", async () => {
    let asked = 0;
    const { seen, query } = reading(() => {
      asked += 1;
      return Promise.resolve(asked > 5 ? null : Buffer.from('{"data":{"result":[}],'));
    });

    await expect(query()).rejects.toThrow(`The server answered ${PATHS.QUERY} with HTTP 200 and a body that is not`);
    expect(asked).toBe(6);
    expect(seen.closed).toBe(1);
  });
});
