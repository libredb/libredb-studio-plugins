/**
 * The rows of one result set (src/rows.ts): how many each part asks for, what a row is refused for, and the cursors
 * within a row. The column types are the driver's own, and the result sets are the ones of tests/helpers/result-set.ts.
 */
import { describe, expect, test } from "bun:test";
import { BATCH_MAX_BYTES, PAGE_MAX_BYTES } from "@libredb/provider-sdk/calls";
import oracledb from "oracledb";
import { mostRowBytes, nextPartRows, ResultRows, RowTooLargeError } from "../../src/rows";
import { resultSet } from "../helpers/result-set";

const column = (dbType: oracledb.DbType, more: Partial<oracledb.Metadata> = {}): oracledb.Metadata => ({
  name: "C",
  dbType,
  ...more,
});
const NUMBER = column(oracledb.DB_TYPE_NUMBER);
const TEXT = column({ num: 2001, name: "DB_TYPE_VARCHAR" }, { byteSize: 4000 });
const CLOB = column(oracledb.DB_TYPE_CLOB);
const CURSOR = column(oracledb.DB_TYPE_CURSOR);

const readerOf = (set: oracledb.ResultSet, columns: readonly oracledb.Metadata[] = set.metaData) =>
  new ResultRows(set, columns, [], (call) => call());

describe("the most a row takes", () => {
  test("is what the server states of its texts and bytes, and little for the types of one small size", () => {
    expect(mostRowBytes([TEXT, column({ num: 2006, name: "DB_TYPE_RAW" }, { byteSize: 16 })])).toBe(4016);
    for (const type of [
      "NUMBER",
      "BINARY_FLOAT",
      "BINARY_DOUBLE",
      "BOOLEAN",
      "DATE",
      "TIMESTAMP",
      "TIMESTAMP_TZ",
      "TIMESTAMP_LTZ",
      "INTERVAL_YM",
      "INTERVAL_DS",
      "ROWID",
    ] as const) {
      expect([type, mostRowBytes([column(oracledb[`DB_TYPE_${type}`])])]).toEqual([type, 64]);
    }
    expect(mostRowBytes([column(oracledb.DB_TYPE_UROWID)])).toBe(5267);
    expect(mostRowBytes([])).toBe(0);
  });

  test("goes by the places of a vector that states how many it has", () => {
    expect(mostRowBytes([column(oracledb.DB_TYPE_VECTOR, { vectorDimensions: 1024 })])).toBe(16_384);
    expect(mostRowBytes([column(oracledb.DB_TYPE_VECTOR)])).toBeUndefined();
  });

  test("is not known where one column does not say it", () => {
    for (const type of [CLOB, CURSOR, column(oracledb.DB_TYPE_BLOB), column({ num: 2024, name: "DB_TYPE_LONG" })]) {
      expect(mostRowBytes([NUMBER, type, TEXT])).toBeUndefined();
    }
  });
});

describe("the rows of the next part", () => {
  test("are 100 and then up to 1,000 where the rows cannot be large", () => {
    expect(nextPartRows(64, 0, 0)).toBe(100);
    expect(nextPartRows(64, 100, 64)).toBe(1000);
    expect(nextPartRows(0, 1000, 0)).toBe(1000);
  });

  test("are as many as fit 8 MiB at their largest, and one at least", () => {
    const mib = 1024 * 1024;
    expect(nextPartRows((8 * mib) / 1000, 100, 0)).toBe(1000);
    expect(nextPartRows(mib, 0, 0)).toBe(8);
    expect(nextPartRows(mib, 100, 0)).toBe(8);
    expect(nextPartRows(mib + 1, 100, 0)).toBe(7);
    expect(nextPartRows(9 * mib, 0, 0)).toBe(1);
  });

  test("are 2 where the columns do not say it, then at most twice as many up to 16 and as fit 1 MiB by the largest", () => {
    expect(nextPartRows(undefined, 0, 0)).toBe(2);
    expect(nextPartRows(undefined, 2, 10)).toBe(4);
    expect(nextPartRows(undefined, 8, 10)).toBe(16);
    expect(nextPartRows(undefined, 16, 10)).toBe(16);
    expect(nextPartRows(undefined, 16, BATCH_MAX_BYTES / 4)).toBe(4);
    expect(nextPartRows(undefined, 16, BATCH_MAX_BYTES / 2)).toBe(2);
    expect(nextPartRows(undefined, 16, BATCH_MAX_BYTES / 2 + 1)).toBe(1);
    expect(nextPartRows(undefined, 16, PAGE_MAX_BYTES)).toBe(1);
  });
});

describe("the rows of a result set", () => {
  test("come part after part, each once and in order, the last part the one that is not full", async () => {
    const set = resultSet(
      [NUMBER],
      Array.from({ length: 2100 }, (_, id) => [id]),
    );
    const rows = readerOf(set);
    const read: unknown[] = [];
    for (let done = false; !done;) {
      // oxlint-disable-next-line no-await-in-loop -- one part after the other.
      const part = await rows.read();
      read.push(...part.rows.map(([id]) => id));
      done = part.done;
    }
    expect(read).toEqual(Array.from({ length: 2100 }, (_, id) => id));
    expect(set.asked).toEqual([100, 1000, 1000, 1000]);
    expect(rows.count).toBe(2100);
  });

  test("of a part that is full to its last row are followed by an empty last part", async () => {
    const rows = readerOf(resultSet([CLOB], [["a"], ["b"]]));
    expect(await rows.read()).toEqual({ rows: [["a"], ["b"]], done: false, bytes: 2 });
    expect(await rows.read()).toEqual({ rows: [], done: true, bytes: 0 });
  });

  test("a row of 1 MiB has each later one announced and read alone, one byte less does not", async () => {
    for (const [bytes, announced, asked] of [
      [BATCH_MAX_BYTES, { nextRowBytes: PAGE_MAX_BYTES }, [2, 1, 1]],
      [BATCH_MAX_BYTES - 1, {}, [2, 1]],
    ] as const) {
      const set = resultSet([CLOB], [["x".repeat(bytes)], ["a"], ["b"]]);
      const rows = readerOf(set);
      const { rows: _rows, ...first } = await rows.read();
      expect(first).toEqual({ done: false, bytes: bytes + 1, ...announced });
      expect(await rows.read()).toEqual({ rows: [["b"]], done: false, bytes: 1, ...announced });
      if (asked.length === 3) expect(await rows.read()).toMatchObject({ rows: [], done: true });
      expect(set.asked).toEqual([...asked]);
    }
  });

  test("announces nothing behind the last one, however large it is", async () => {
    const rows = readerOf(resultSet([CLOB], [["x".repeat(BATCH_MAX_BYTES)]]));
    expect(Object.keys(await rows.read())).not.toContain("nextRowBytes");
  });

  test("have their values in the form of their column, a NULL too, by the place and not by the name", async () => {
    const set = resultSet(
      [NUMBER, NUMBER],
      [
        [1, 2],
        [null, 3],
      ],
    );
    const forms = [undefined, (value: unknown) => `form of ${String(value)}`];
    const rows = new ResultRows(set, set.metaData, forms, (call) => call());
    expect((await rows.read()).rows).toEqual([
      [1, "form of 2"],
      [null, "form of 3"],
    ]);
  });

  test("a row of 32 MiB is answered, one byte more is refused, whichever of its values take them", async () => {
    const half = "x".repeat(PAGE_MAX_BYTES / 2);
    const whole = await readerOf(resultSet([CLOB, CLOB], [[half, half]])).read();
    expect(whole.bytes).toBe(PAGE_MAX_BYTES);
    const refused = await readerOf(resultSet([CLOB, CLOB], [[half, `${half}x`]]))
      .read()
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(RowTooLargeError);
    expect(refused).toMatchObject({
      kind: "query",
      message:
        "One row of the result takes more than 32 MiB and cannot be read here. Select fewer or smaller columns, for example a part of the largest value with DBMS_LOB.SUBSTR(), or its size with DBMS_LOB.GETLENGTH().",
    });
  });

  test("are measured by the bytes of their texts, not by their letters", async () => {
    const { bytes } = await readerOf(resultSet([CLOB, CLOB], [["ğ".repeat(10), Buffer.alloc(7)]])).read();
    expect(bytes).toBe(27);
  });

  test("a document is measured by the values within it", async () => {
    const { bytes } = await readerOf(resultSet([CLOB], [[{ key: ["x".repeat(1000), null, 1] }]])).read();
    expect(bytes).toBe(8 + 3 + 8 + 1000 + 8 + 8);
  });

  test("a value the driver had cut is refused as the row it is of, and never shown as empty", async () => {
    const refused = await readerOf(resultSet([NUMBER, CLOB], [[1, undefined]]))
      .read()
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(RowTooLargeError);
  });
});

describe("a cursor within a row", () => {
  const nested = (rows: unknown[][]) =>
    resultSet(
      [
        { ...NUMBER, name: "1000" },
        { ...CLOB, name: "__proto__" },
      ],
      rows,
    );

  test("is read to its end as records under its columns' names, and closed", async () => {
    const cursors = [
      nested([
        [1, "a"],
        [2, "b"],
        [3, "c"],
      ]),
      nested([]),
    ];
    const { rows } = await readerOf(
      resultSet(
        [NUMBER, CURSOR],
        [
          [1, cursors[0]],
          [2, null],
          [3, cursors[1]],
        ],
      ),
    ).read();
    expect(rows).toHaveLength(2);
    const [first] = rows as [[number, Record<string, unknown>[]]];
    expect(first[1].map((record) => Object.entries(record))).toEqual(
      [
        [1, "a"],
        [2, "b"],
        [3, "c"],
      ].map(([id, text]) => [
        ["1000", id],
        ["__proto__", text],
      ]),
    );
    expect(cursors[0]!.closes).toBe(1);
  });

  test("counts into its row: past 32 MiB together the row is refused, and every cursor of the part is closed", async () => {
    const part = "x".repeat(PAGE_MAX_BYTES / 4);
    const cursors = [0, 1, 2].map(() =>
      nested([
        [1, part],
        [2, part],
      ]),
    );
    const refused = await readerOf(
      resultSet(
        [CURSOR, CURSOR],
        [
          [cursors[0], cursors[1]],
          [cursors[2], null],
        ],
      ),
    )
      .read()
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(RowTooLargeError);
    expect(cursors.map(({ closes }) => closes)).toEqual([1, 1, 1]);
    // The third is of a row nobody will see.
    expect(cursors[2]!.asked).toEqual([]);
  });

  test("that fails, or whose close does, fails the read", async () => {
    for (const failing of ["getRows", "close"] as const) {
      const cursor = nested([[1, "a"]]);
      Object.assign(cursor, { [failing]: () => Promise.reject(new Error(`no ${failing}`)) });
      // oxlint-disable-next-line no-await-in-loop -- one case after the other.
      await expect(readerOf(resultSet([CURSOR], [[cursor]])).read()).rejects.toThrow(`no ${failing}`);
    }
  });
});
