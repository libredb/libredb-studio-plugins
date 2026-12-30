/**
 * The documents of a statement, read as they are asked for: the served record against a local server that writes each
 * answer as the test says, over the SDK's own transport.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ServerResponse } from "node:http";
import { ROW_QUEUE_BYTES, staysTextWarning } from "@libredb/provider-sdk/calls";
import { ANSWER_SENTENCES } from "../../src/answer-list";
import { REQUESTED_SENTENCES } from "../../src/console/requested";
import { RESULT_SENTENCES, shapeResult } from "../../src/results";
import {
  answerJson,
  type Answering,
  document,
  documentName,
  type DocumentServer,
  documentServer,
  executed,
  nextOf,
  PROJECT,
  readToEnd,
  row,
  text,
} from "../helpers/document-server";
import { refusalOf } from "../helpers/served";

const TARGET = { projectId: PROJECT, databaseId: "(default)" };
const QUERY = 'db.collection("c").limit(1000)';
const KIB = 1024;

let server: DocumentServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function serving(answering: Answering) {
  server = await documentServer(answering);
  return server;
}

const failureOf = async (call: Promise<unknown>) =>
  call.then(
    () => {
      throw new Error("expected a failure");
    },
    (error: unknown) => refusalOf(error),
  );

const int = (value: number) => ({ integerValue: String(value) });
const long = (kib: number) => text("\u0131\u{1F30A} ".repeat((kib * KIB) / 7));

/** Writes `values` as the elements of a list that stays open. */
function begin(response: ServerResponse, values: readonly unknown[]): void {
  response.write(`[${values.map((value) => JSON.stringify(value)).join(",")},`);
}

describe("a small result", () => {
  test("is answered whole, with its count and what is to say of it", async () => {
    const fields = Object.fromEntries(Array.from({ length: 600 }, (_, at) => [`f${at}`, int(at)]));
    const { provider } = await serving((response) =>
      answerJson(response, [row("c/a", fields), row("c/b", { z: int(1) })]),
    );
    const { answer, source } = await executed(provider, QUERY);
    expect(source.rowCount).toBe(2);
    expect(source.columns).toHaveLength(500);
    expect(answer.warnings.map(({ message }) => message)).toEqual([RESULT_SENTENCES.columnCap(602)]);
    expect(await source.close()).toBeUndefined();
  });

  test("ends below 256 KiB of text, and at that size its rows are read as they are asked for", async () => {
    // What is read of an answer goes 64 KiB at a time, and its end is met by the read after the last of them.
    const sized = (bytes: number) => {
      const empty = JSON.stringify([row("c/a", { t: text("") }), row("c/b")]).length;
      return JSON.stringify([row("c/a", { t: text("x".repeat(bytes - empty)) }), row("c/b")]);
    };
    let bytes = ROW_QUEUE_BYTES - 1;
    const { provider } = await serving((response) => {
      response.end(sized(bytes));
    });
    expect((await executed(provider, QUERY)).source.rowCount).toBe(2);
    bytes += 1;
    const { source } = await executed(provider, QUERY);
    expect(source.rowCount).toBeUndefined();
    const { rows, end } = await readToEnd(source);
    expect(rows.map(({ __name__ }) => __name__)).toEqual(["c/a", "c/b"]);
    expect(end).toEqual({ rowCount: 2 });
  });
});

describe("a larger result", () => {
  test("has the rows, the columns, the types and the count of the whole answer", async () => {
    let seed = 7;
    const random = (most: number) => (seed = (seed * 48_271) % 2_147_483_647) % most;
    const values = [
      () => int(random(1_000)),
      () => text("\u0131".repeat(random(3_000))),
      () => ({ nullValue: null }),
      () => ({ doubleValue: "NaN" }),
      () => ({ arrayValue: { values: [int(1), text("\u{1F30A}")] } }),
      () => ({ mapValue: { fields: { "a.b": int(2), "": text("x") } } }),
      () => ({ referenceValue: documentName("c/other") }),
    ];
    for (let round = 0; round < 12; round += 1) {
      const elements = Array.from({ length: 300 + random(500) }, (_, at) =>
        random(20) === 0
          ? { readTime: "2026-10-12T00:00:00Z" }
          : row(
              `c/${at}`,
              Object.fromEntries(Array.from({ length: random(8) }, () => [`k${random(12)}`, values[random(7)]!()])),
            ),
      );
      // oxlint-disable-next-line no-await-in-loop -- one round after the other.
      const { provider } = await serving((response) => answerJson(response, elements));
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const read = await readToEnd((await executed(provider, QUERY)).source);
      const whole = shapeResult(elements, { kind: "documents" }, TARGET);
      expect(read.rows).toEqual(whole.rows.map((cells) => ({ ...cells })));
      expect(new Set(read.names)).toEqual(new Set(whole.fields));
      expect(read.end.rowCount).toBe(whole.rows.length);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await server?.close();
      server = undefined;
    }
  });

  test("shows the columns of the documents so far, and later ones bring theirs", async () => {
    const { provider } = await serving((response) => {
      begin(response, [row("c/a", { b: long(300), n: int(1) })]);
      response.end(
        JSON.stringify([
          row("c/b", { a: int(5), n: text("one") }),
          row("c/d", { a: int(6), n: { nullValue: null } }),
        ]).slice(1),
      );
    });
    const { answer, source } = await executed(provider, QUERY);
    expect(source.columns.map(({ name, type }) => [name, type])).toEqual([
      ["__name__", "string"],
      ["b", "string"],
      ["n", "integer"],
    ]);
    expect(answer.warnings).toEqual([]);
    const { names, types, rows, end } = await readToEnd(source);
    expect(names).toEqual(["__name__", "b", "n", "a"]);
    expect(types.get("a")).toBe("integer");
    expect(rows[1]).toEqual({ __name__: "c/b", a: 5, n: "one" });
    expect(end).toEqual({ rowCount: 3, warnings: [{ message: RESULT_SENTENCES.laterTypes(["n"]) }] });
  });

  test("names the columns whose header later documents do not fit, of which a null is none", async () => {
    const vector = (...values: number[]) => ({
      mapValue: {
        fields: {
          __type__: text("__vector__"),
          value: { arrayValue: { values: values.map((value) => ({ doubleValue: value })) } },
        },
      },
    });
    const { provider } = await serving((response) => {
      begin(response, [row("c/a", { b: long(300), empty: int(1), same: vector(1, 2), wider: vector(1, 2) })]);
      response.end(
        JSON.stringify([row("c/b", { empty: { nullValue: null }, same: vector(3, 4), wider: vector(1, 2, 3) })]).slice(
          1,
        ),
      );
    });
    const { source } = await executed(provider, QUERY);
    expect(source.columns.find(({ name }) => name === "same")?.vector).toEqual({
      kind: "dense",
      dtype: "float64",
      dimension: 2,
    });
    expect((await readToEnd(source)).end.warnings).toEqual([{ message: RESULT_SENTENCES.laterTypes(["wider"]) }]);
  });

  test("of chosen fields has their columns from the start, whichever document has them first", async () => {
    const { provider } = await serving((response) => {
      begin(response, [row("c/a", { b: long(300) })]);
      response.end(JSON.stringify([row("c/b", { late: int(1) }), row("c/d", { late: int(2) })]).slice(1));
    });
    const { source } = await executed(provider, 'db.collection("c").select("b", "late").limit(1000)');
    expect(source.columns.map(({ name }) => name)).toEqual(["__name__", "b", "late"]);
    const { rows, end } = await readToEnd(source);
    expect(rows.slice(1)).toEqual([
      { __name__: "c/b", late: 1 },
      { __name__: "c/d", late: 2 },
    ]);
    expect(end).toEqual({ rowCount: 3 });
  });

  test("whose first document is large says its size before any row", async () => {
    const { provider } = await serving((response) => answerJson(response, [row("c/a", { b: long(3_000) })]));
    const { batches } = await readToEnd((await executed(provider, QUERY)).source);
    expect(batches[0]?.rows).toEqual([]);
    expect(batches[0]?.nextRowBytes).toBeGreaterThan(3_000_000);
    expect(batches[1]?.rows).toHaveLength(1);
  });

  test("shows 500 columns, and counts the others for the end", async () => {
    const fields = (from: number, count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, at) => [`f${String(from + at).padStart(4, "0")}`, int(at)]));
    const { provider } = await serving((response) => {
      begin(response, [row("c/a", { ...fields(0, 497), long: long(300) })]);
      response.end(JSON.stringify([row("c/b", fields(1_000, 3)), row("c/d", fields(1_001, 4))]).slice(1));
    });
    const { source } = await executed(provider, QUERY);
    expect(source.columns).toHaveLength(499);
    const { names, rows, end } = await readToEnd(source);
    expect(names).toHaveLength(500);
    expect(rows[1]).toEqual({ __name__: "c/b", f1000: 0 });
    expect(rows[2]).toEqual({ __name__: "c/d" });
    expect(end).toEqual({ rowCount: 3, warnings: [{ message: RESULT_SENTENCES.columnCap(504) }] });
  });

  test("shows the lists and maps of a document with more than 250,000 parts as text", async () => {
    const list = (count: number) => ({ arrayValue: { values: Array(count).fill({ nullValue: null }) } });
    const map = { mapValue: { fields: { '\u0131"': text('a"\n'), "7": list(2), __proto__x: { mapValue: {} } } } };
    const vector = {
      mapValue: {
        fields: {
          __type__: text("__vector__"),
          value: { arrayValue: { values: [{ doubleValue: 1.5 }] } },
          more: int(1),
        },
      },
    };
    const fields = (count: number) => ({
      big: list(count),
      map,
      n: int(7),
      nested: { arrayValue: { values: [map, vector] } },
    });
    const { provider } = await serving((response) =>
      answerJson(response, [row("c/a", { ...fields(249_000) }), row("c/b", fields(260_000)), row("c/d", { map })]),
    );
    const { rows, end } = await readToEnd((await executed(provider, QUERY)).source);
    const [values = {}, texts = {}, small = {}] = rows;
    expect(values.big).toHaveLength(249_000);
    expect(texts.big).toBe(JSON.stringify(Array(260_000).fill(null)));
    for (const name of ["map", "nested"]) expect(texts[name]).toBe(JSON.stringify(values[name]));
    expect(texts.n).toBe(7);
    expect(small.map).toEqual(values.map);
    expect(end).toEqual({ rowCount: 3, warnings: [staysTextWarning(["big", "map", "nested"])] });
  });

  test("lists with as many parts that take less than 1 MiB as text stay values", async () => {
    const empties = { arrayValue: { values: Array(260_000).fill({ mapValue: {} }) } };
    const { provider } = await serving((response) => answerJson(response, [row("c/a", { empties })]));
    const { rows, end } = await readToEnd((await executed(provider, QUERY)).source);
    expect(rows[0]?.empties).toHaveLength(260_000);
    expect(end).toEqual({ rowCount: 1 });
  });

  test("says no count when it was closed before its end, and its connection is ended", async () => {
    const gone = Promise.withResolvers<void>();
    const { provider } = await serving((response) => {
      response.on("close", () => gone.resolve());
      begin(response, [row("c/a", { b: long(300) }), row("c/b")]);
    });
    const { source } = await executed(provider, QUERY);
    expect((await nextOf(source, 1)).rows).toHaveLength(1);
    expect(await source.close()).toEqual({});
    await gone.promise;
  });

  test("a document of 1 MiB and more is announced by the batch before it", async () => {
    const { provider } = await serving((response) =>
      answerJson(response, [
        row("c/a", { b: long(100) }),
        row("c/b", { b: long(3_000) }),
        row("c/d", { b: long(2_000) }),
      ]),
    );
    const { source } = await executed(provider, QUERY);
    const { batches, end } = await readToEnd(source);
    for (const [at, batch] of batches.entries()) {
      if (batch.rows.some((cells) => String(cells[1]).length > 500_000)) {
        expect(batch.rows).toHaveLength(1);
        expect(batches[at - 1]?.nextRowBytes).toBeGreaterThan(2_000_000);
      }
    }
    expect(batches.filter(({ nextRowBytes }) => nextRowBytes !== undefined)).toHaveLength(2);
    expect(end).toEqual({ rowCount: 3 });
  });
});

describe("a result that fails behind its first documents", () => {
  const FAILED = { error: { code: 400, status: "FAILED_PRECONDITION", message: "The query was stopped halfway" } };

  test("fails with Firestore's words in the read that finds them, and in every later one", async () => {
    const { provider } = await serving((response) => {
      begin(response, [row("c/a", { b: long(300) }), row("c/b")]);
      response.end(`${JSON.stringify(FAILED)}]`);
    });
    const { source } = await executed(provider, QUERY);
    expect((await nextOf(source)).done).toBe(false);
    const failed = await failureOf(readToEnd(source));
    expect(failed.message).toContain("The query was stopped halfway");
    expect(await failureOf(nextOf(source))).toEqual(failed);
    expect(await source.close()).toEqual({});
  });

  test("a document that cannot be read ends the answer, and nothing is said of the ones before it", async () => {
    const broken = { document: { fields: {} } };
    const large = row("c/a", { b: long(300), n: int(1) });
    let elements: readonly unknown[] = [
      large,
      row("c/b", { b: long(300) }),
      row("c/d", { n: text("one") }),
      row("c/e", { b: long(300) }),
      broken,
    ];
    let gone = Promise.withResolvers<void>();
    const { provider } = await serving((response) => {
      response.on("close", () => gone.resolve());
      begin(response, elements);
    });
    const malformed = RESULT_SENTENCES.malformed("a document");
    const { source } = await executed(provider, QUERY);
    const failed = await failureOf(readToEnd(source));
    expect(failed.message).toContain(malformed);
    expect(await failureOf(nextOf(source))).toEqual(failed);
    // The connection is ended by the failure, before the result is closed.
    await gone.promise;
    expect(await source.close()).toEqual({});
    // The same of the documents Studio is to be answered with.
    gone = Promise.withResolvers();
    elements = [broken, large, row("c/b")];
    expect((await failureOf(executed(provider, QUERY))).message).toContain(malformed);
    await gone.promise;
  });

  test("before Studio was answered fails the statement with the same words", async () => {
    const { provider } = await serving((response) => answerJson(response, [row("c/a"), FAILED]));
    expect((await failureOf(executed(provider, QUERY))).message).toContain("The query was stopped halfway");
  });

  test("an answer that breaks off is no end", async () => {
    let cut: (response: ServerResponse) => void = (response) => response.destroy();
    const { provider } = await serving((response) => {
      begin(response, [row("c/a", { b: long(300) }), row("c/b")]);
      cut(response);
    });
    const broken = (await executed(provider, QUERY).catch(() => undefined))?.source;
    if (broken !== undefined) {
      await failureOf(readToEnd(broken));
      expect((await broken.close())?.rowCount).toBeUndefined();
    }
    cut = (response) => response.end();
    const { source } = await executed(provider, QUERY);
    expect((await failureOf(readToEnd(source))).message).toBe(ANSWER_SENTENCES.notJson);
    expect((await source.close())?.rowCount).toBeUndefined();
  });
});

describe("a result that waits for its reader", () => {
  const waiting: Answering = (response, { body }) => {
    if (JSON.stringify(body).includes('"small"')) answerJson(response, [row("small/a")]);
    else begin(response, [row("c/a", { b: long(300) }), row("c/b")]);
  };

  test("holds up neither another statement nor another result, however many wait", async () => {
    const { provider } = await serving(waiting);
    const results = await Promise.all(Array.from({ length: 20 }, () => executed(provider, QUERY)));
    expect((await executed(provider, 'db.collection("small").limit(1)')).source.rowCount).toBe(1);
    for (const { source } of results) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, the last while all others wait.
      expect((await nextOf(source)).rows.length).toBeGreaterThan(0);
    }
    await Promise.all(results.map(({ source }) => source.close()));
  });

  test("is ended by a cancel of its run, and says so in every later read", async () => {
    const { provider } = await serving(waiting);
    const { source } = await executed(provider, QUERY, "run-1");
    await nextOf(source);
    const second = nextOf(source).then(() => failureOf(nextOf(source)));
    expect(await provider.cancelQuery("run-1")).toBe(true);
    const cancelled = await second.catch((error: unknown) => refusalOf(error));
    expect(cancelled).toMatchObject({ kind: "cancelled", message: "The query was cancelled." });
    await provider.disconnect();
    expect(await failureOf(nextOf(source))).toEqual(cancelled);
    await source.close();
  });

  test("can be cancelled no more once it is closed", async () => {
    const { provider } = await serving(waiting);
    const { source } = await executed(provider, QUERY, "run-1");
    await source.close();
    expect(await provider.cancelQuery("run-1")).toBe(false);
  });

  test("is ended by the close of its connection", async () => {
    const gone = Promise.withResolvers<void>();
    const { provider } = await serving((response) => {
      response.on("close", () => gone.resolve());
      begin(response, [row("c/a", { b: long(300) }), row("c/b")]);
    });
    const { source } = await executed(provider, QUERY);
    await provider.disconnect();
    await gone.promise;
    await failureOf(readToEnd(source));
    expect((await source.close())?.rowCount).toBeUndefined();
  });
});

describe("documents a statement names", () => {
  const READ_AT = "2026-10-12T00:00:00.000001Z";
  const namesIn = (body: Record<string, unknown>) => body.documents as string[];
  const pathOf = (name: string) => name.slice(documentName("").length);
  const getAll = (paths: readonly string[]) => `db.getAll(${paths.map((path) => `db.doc("${path}")`).join(", ")})`;
  const names = (rows: readonly Record<string, unknown>[]) => rows.map(({ __name__ }) => __name__);

  test("come in the order it names them, missing ones told once, with each request bounded", async () => {
    const { provider, asked } = await serving((response, { body }) => {
      const answers = namesIn(body).map((name) =>
        name.endsWith("9")
          ? { missing: name, readTime: READ_AT }
          : { found: document(pathOf(name), { b: long(60) }), readTime: READ_AT },
      );
      answerJson(response, answers.toReversed());
    });
    const paths = Array.from({ length: 150 }, (_, at) => `c/${at}`);
    const order = [...paths, "c/3", "c/9"];
    const { rows, end } = await readToEnd((await executed(provider, getAll(order))).source);
    expect(names(rows)).toEqual(order.filter((path) => !path.endsWith("9")));
    expect(end.rowCount).toBe(rows.length);
    expect(end.warnings).toEqual([
      { message: RESULT_SENTENCES.missingDocuments(paths.filter((path) => path.endsWith("9"))) },
    ]);
    const sizes = asked.map(({ body }) => namesIn(body).length);
    expect(sizes[0]).toBe(100);
    // 60 KB each: about 70 of them fit the 4 MiB that may wait.
    expect(Math.max(...sizes.slice(1))).toBeLessThan(100);
    expect(sizes.length).toBeLessThan(10);
    // One state of the database: what the first request read, the others read as of its time.
    expect(asked.map(({ body }) => body.readTime)).toEqual([undefined, ...sizes.slice(1).map(() => READ_AT)]);
  });

  test("are all as of one time where the first request found none", async () => {
    const { provider, asked } = await serving((response, { body }) => {
      const answers = namesIn(body).map((name) =>
        pathOf(name).startsWith("gone")
          ? { missing: name, readTime: READ_AT }
          : { found: document(pathOf(name), { b: long(5) }), readTime: READ_AT },
      );
      answerJson(response, answers);
    });
    const paths = Array.from({ length: 150 }, (_, at) => (at < 100 ? `gone/${at}` : `c/${at}`));
    expect(names((await readToEnd((await executed(provider, getAll(paths))).source)).rows)).toEqual(paths.slice(100));
    expect(asked.map(({ body }) => body.readTime)).toEqual([undefined, READ_AT]);
  });

  test("a later request that Firestore refuses says since when it reads", async () => {
    let code = 400;
    const { provider } = await serving((response, { body }) => {
      if (body.readTime === undefined) {
        answerJson(
          response,
          namesIn(body).map((name) => ({ found: document(pathOf(name), { b: long(5) }), readTime: READ_AT })),
        );
        return;
      }
      response.statusCode = code;
      answerJson(response, { error: { code, status: "FAILED_PRECONDITION", message: "too old" } });
    });
    const { source } = await executed(provider, getAll(Array.from({ length: 150 }, (_, at) => `c/${at}`)));
    const failed = await failureOf(readToEnd(source));
    expect(failed.message).toBe(`too old (FAILED_PRECONDITION). ${REQUESTED_SENTENCES.readTimeRefused(READ_AT)}`);
    expect((await source.close())?.rowCount).toBeUndefined();
    // Another refusal has nothing to do with the time.
    code = 503;
    const other = await executed(provider, getAll(Array.from({ length: 150 }, (_, at) => `c/${at}`)));
    expect((await failureOf(readToEnd(other.source))).message).not.toContain(READ_AT);
  });

  test("of a small answer are asked for once and answered whole", async () => {
    const { provider, asked } = await serving((response, { body }) =>
      answerJson(
        response,
        namesIn(body)
          .toReversed()
          .map((name) => ({ found: document(pathOf(name)) })),
      ),
    );
    const { source } = await executed(provider, getAll(["c/b", "c/a", "c/b"]));
    expect(source.rowCount).toBe(3);
    expect(names((await readToEnd(source)).rows)).toEqual(["c/b", "c/a", "c/b"]);
    expect(asked).toHaveLength(1);
    expect(namesIn(asked[0]!.body)).toEqual([documentName("c/b"), documentName("c/a")]);
  });

  test("a large one that waited is announced before its turn", async () => {
    const { provider } = await serving((response, { body }) =>
      answerJson(
        response,
        namesIn(body)
          .toReversed()
          .map((name) => ({ found: document(pathOf(name), { b: long(1_500) }) })),
      ),
    );
    const { batches, rows } = await readToEnd((await executed(provider, getAll(["c/a", "c/b"]))).source);
    expect(names(rows)).toEqual(["c/a", "c/b"]);
    for (const [at, batch] of batches.entries()) {
      if (batch.rows.length > 0) expect(batches[at - 1]?.nextRowBytes).toBeGreaterThan(1_500_000);
    }
    // Never two batches in a row with no row in them.
    expect(batches.some((batch, at) => batch.rows.length === 0 && batches[at + 1]?.rows.length === 0)).toBe(false);
  });

  test("one that fails halfway says so", async () => {
    const { provider } = await serving((response, { body }) => {
      begin(response, [{ found: document(pathOf(namesIn(body)[0]!), { b: long(300) }) }]);
      response.end('{"error":{"code":400,"status":"FAILED_PRECONDITION","message":"stopped halfway"}}]');
    });
    const { source } = await executed(provider, getAll(["c/a", "c/b"]));
    expect((await failureOf(readToEnd(source))).message).toContain("stopped halfway");
  });

  test("one document by itself is read as it is asked for", async () => {
    const { provider } = await serving((response, { body }) =>
      answerJson(response, [{ found: document(pathOf(namesIn(body)[0]!), { b: long(300) }) }]),
    );
    const { source } = await executed(provider, 'db.doc("c/a").get()');
    expect(names((await readToEnd(source)).rows)).toEqual(["c/a"]);
  });
});

describe("a statement that shows no fields", () => {
  test("a listing reads its pages and keeps the names", async () => {
    const { provider, asked } = await serving((response, { path }) =>
      answerJson(response, {
        documents: Array.from({ length: 50 }, (_, at) =>
          document(`c/${path.includes("pageToken") ? "y" : "x"}${at}`, { b: long(40) }),
        ),
        nextPageToken: "more",
      }),
    );
    const { answer, source } = await executed(provider, 'db.collection("c").listDocuments()');
    expect(source.rowCount).toBe(100);
    expect(asked).toHaveLength(2);
    expect(answer.warnings).not.toEqual([]);
  });

  test("a listing with a document that cannot be read ends its answer", async () => {
    const gone = Promise.withResolvers<void>();
    const { provider } = await serving((response) => {
      response.on("close", () => gone.resolve());
      response.write('{"documents":[{"fields":{}},');
    });
    await failureOf(executed(provider, 'db.collection("c").listDocuments()'));
    await gone.promise;
  });
});
