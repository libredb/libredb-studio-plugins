/** A block's bytes: its cells in every shape a column has, and one that is cut or lies about a length, which is refused. */
import { describe, expect, test } from "bun:test";
import { readBlock } from "../../src/block";
import { type HeadColumn, TIME_PLACE } from "../../src/session";
import { type BlockOptions, encodeBlock, type FakeColumn } from "../helpers/wire";

const UNREADABLE = "The server sent a message this package cannot read.";
const headOf = (columns: readonly FakeColumn[]): readonly HeadColumn[] =>
  columns.map(({ name, type }, place) => ({ name, type, place }));
const column = (type: string): FakeColumn => ({ name: type, type });

function rowsOf(bytes: Buffer, head: readonly HeadColumn[], passed = 0): unknown[][] {
  const block = readBlock(bytes, head);
  block.skip(passed);
  return Array.from({ length: block.rows - passed }, () => block.next("ms"));
}

const COLUMNS = ["BOOLEAN", "INT32", "INT64", "DOUBLE", "TEXT"].map(column);
const ROWS = [
  [true, 1, 10, 0.5, "a"],
  [null, null, null, null, null],
  [false, -1, -10, -0.5, ""],
  [true, 2, 20, 1.5, "é𝒳"],
  ...Array.from({ length: 6 }, (_, at) => [at % 2 === 0, at, at, at, at % 3 === 0 ? null : `row ${at}`]),
];
const BLOCK = encodeBlock(COLUMNS, ROWS);

describe("the rows of a block", () => {
  test("are what was written, with a null in any column", () => {
    expect(rowsOf(BLOCK, headOf(COLUMNS))).toEqual(ROWS);
  });

  test("behind any number that is passed over are the same", () => {
    for (let passed = 0; passed <= ROWS.length; passed += 1) {
      expect(rowsOf(BLOCK, headOf(COLUMNS), passed)).toEqual(ROWS.slice(passed));
    }
  });

  test("lie where the head says, the time in front and a column twice", () => {
    const options: BlockOptions = { times: [1_000, 2_000] };
    const bytes = encodeBlock(
      [column("INT32"), column("TEXT")],
      [
        [1, "a"],
        [2, "b"],
      ],
      options,
    );
    const head = [
      { name: "x", type: "TEXT", place: 1 },
      { name: "Time", type: "TIMESTAMP", place: TIME_PLACE },
      { name: "y", type: "INT32", place: 0 },
      { name: "z", type: "TEXT", place: 1 },
    ];
    expect(rowsOf(bytes, head)).toEqual([
      ["a", "1970-01-01T00:00:01.000Z", 1, "a"],
      ["b", "1970-01-01T00:00:02.000Z", 2, "b"],
    ]);
  });

  test("share the value of a column that states one for all, null among them", () => {
    for (const cell of ["same", null]) {
      const columns = [column("TEXT"), column("INT32")];
      const rows = [1, 2, 3].map((each) => [cell, each]);
      const bytes = encodeBlock(columns, rows, { repeated: [0] });
      expect(rowsOf(bytes, headOf(columns), 1)).toEqual(rows.slice(1));
    }
  });

  test("take their values from a list the block states once, by the place of each", () => {
    // What 2.0.12 answered to a window function: a time and a DOUBLE of two values, for four rows.
    const answered = Buffer.from(
      "0000000202040000000404020502000000000000000000000000000000000000000000000000000100000000000000010000000000000002020000000200403480000000000040358000000000000000000400000000000000000000000100000001",
      "hex",
    );
    const head = headOf([column("TIMESTAMP"), column("DOUBLE")]);
    const rows = [
      ["1970-01-01T00:00:00.000Z", 20.5],
      ["1970-01-01T00:00:00.001Z", 20.5],
      ["1970-01-01T00:00:00.001Z", 21.5],
      ["1970-01-01T00:00:00.002Z", 21.5],
    ];
    expect(rowsOf(answered, head)).toEqual(rows);
    expect(rowsOf(answered, head, 3)).toEqual(rows.slice(3));
    // A text among them, and a null.
    const list = ["00000001", "05", "00000003", "04", "05", "02", "00", "0000000000000000"];
    const texts = ["03", "00000002", "01", "40", "00000001", "61", "00000003", "00000001", "00000000", "00000000"];
    const written = Buffer.from([...list, ...texts].join(""), "hex");
    expect(rowsOf(written, headOf([column("TEXT")]))).toEqual([[null], ["a"], ["a"]]);
    // A place outside the list, a list inside a list, one of a count that lies, and one for another count of rows.
    for (const [at, byte] of [
      [written.length - 1, 2],
      [written.length - 4, 0x80],
      [21, 5],
      [22, 0x80],
      [36, 2],
    ] as const) {
      const broken = Buffer.from(written);
      broken[at] = byte;
      expect(() => readBlock(broken, headOf([column("TEXT")]))).toThrow(UNREADABLE);
    }
  });

  test("are what was written at each border of a byte of nulls, whatever the shape of a column", () => {
    // The same numbers in each run.
    let seed = 20_261_229;
    const draw = (below: number): number => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return (seed >>> 8) % below;
    };
    const cellOf: Readonly<Record<string, () => unknown>> = {
      BOOLEAN: () => draw(2) === 0,
      INT32: () => draw(1_000) - 500,
      INT64: () => draw(1_000) - 500,
      DOUBLE: () => draw(1_000) / 8,
      TEXT: () => "é𝒳a".repeat(draw(3)),
    };
    for (const count of [1, 2, 7, 8, 9, 15, 16, 17, 63, 64, 65, 255, 256, 257]) {
      for (let round = 0; round < 20; round += 1) {
        const [nulls, shapes] = [COLUMNS.map(() => draw(3)), COLUMNS.map(() => draw(3))];
        const made = Array.from({ length: count }, () =>
          COLUMNS.map(({ type }, at) => (nulls[at] === 0 || draw(nulls[at]! * 2) > 0 ? cellOf[type]!() : null)),
        );
        const rows = made.map((row) => row.map((cell, at) => (shapes[at] === 1 ? made[0]![at] : cell)));
        const placed = (shape: number) => COLUMNS.flatMap((_, at) => (shapes[at] === shape ? [at] : []));
        const bytes = encodeBlock(COLUMNS, rows, { repeated: placed(1), listed: placed(2) });
        const passed = draw(count + 1);
        expect(rowsOf(bytes, headOf(COLUMNS), passed)).toEqual(rows.slice(passed));
        expect(() => readBlock(bytes.subarray(0, -1), headOf(COLUMNS))).toThrow(UNREADABLE);
      }
    }
  });

  test("have a width, which the longest value decides", () => {
    // Nine bits and values of 8, 4, 8, 8 and 7 bytes, a row's time among them.
    expect(readBlock(BLOCK, headOf(COLUMNS)).widest).toBe(8 + 1 + 4 + 8 + 8 + Buffer.byteLength("é𝒳"));
    expect(
      readBlock(encodeBlock([column("TEXT")], [["x".repeat(5_000)], ["y"]]), headOf([column("TEXT")])).widest,
    ).toBe(5_008);
  });

  test("of a type the package does not know are null, whatever they hold", () => {
    const columns = [column("OBJECT"), column("INT32")];
    expect(
      rowsOf(
        encodeBlock(columns, [
          ["x", 1],
          ["yy", 2],
        ]),
        headOf(columns),
        1,
      ),
    ).toEqual([[null, 2]]);
  });
});

describe("a block is refused", () => {
  const refused = (bytes: Buffer, head = headOf(COLUMNS)) => expect(() => readBlock(bytes, head)).toThrow(UNREADABLE);

  test("of more rows or columns than the package takes, and not of as many", () => {
    // One value for all rows, so a block of any count is as short.
    const same = encodeBlock([column("INT32")], [[7]], { repeated: [0] });
    const wide = (count: number) =>
      encodeBlock(
        Array.from({ length: count }, () => column("BOOLEAN")),
        [],
      );
    same.writeInt32BE(1_000_000, 5);
    expect(readBlock(same, headOf([column("INT32")])).rows).toBe(1_000_000);
    expect(readBlock(wide(10_000), []).rows).toBe(0);
    same.writeInt32BE(1_000_001, 5);
    refused(same, headOf([column("INT32")]));
    refused(wide(10_001), []);
  });

  test("of a column that lists more values than a block has rows, and not of as many", () => {
    // Values of one bit each, in a block of two columns whose cells are more than the values listed.
    const rows = 600_000;
    const listing = (count: number): Buffer => {
      const head = Buffer.from([0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 4, 5, 4, 2, 0, ...Array(8).fill(0)]);
      head.writeInt32BE(rows, 6);
      const list = Buffer.from([0, 0, 0, 0, 0, 0]);
      list.writeInt32BE(count, 1);
      const places = Buffer.alloc(4 + 4 * rows);
      places.writeInt32BE(rows);
      return Buffer.concat([head, list, Buffer.alloc(Math.ceil(count / 8)), places, Buffer.from([0, 0, 0])]);
    };
    const head = headOf([column("BOOLEAN"), column("BOOLEAN")]);
    expect(readBlock(listing(1_000_000), head).rows).toBe(rows);
    refused(listing(1_000_001), head);
  });

  test("cut at any byte, and with one more", () => {
    for (let length = 0; length < BLOCK.length; length += 1) refused(BLOCK.subarray(0, length));
    refused(Buffer.concat([BLOCK, Buffer.alloc(1)]));
  });

  test("where a count or a length states more than there is, or less than nothing", () => {
    const bytes = encodeBlock([column("TEXT")], [["abc"]]);
    const head = headOf([column("TEXT")]);
    expect(() => readBlock(bytes, head)).not.toThrow();
    // The counts of the columns and of the rows, and the length of the text.
    for (const at of [0, 5, bytes.length - 7]) {
      for (const stated of [0x7fffffff, -1, bytes.readInt32BE(at) + 1]) {
        const broken = Buffer.from(bytes);
        broken.writeInt32BE(stated, at);
        refused(broken, head);
      }
    }
  });

  test("where a length leads back, so that the bytes of one column are read as the next", () => {
    // 22 texts of -4 bytes each, whose length read as the next column says that all of its rows are null.
    const crossed = "000000020501000000160403010200000000000000000000fffffffc";
    refused(Buffer.from(crossed, "hex"), headOf([column("TEXT"), column("INT32")]));
  });

  test("with an encoding it does not know, one inside itself, or one its type has not", () => {
    const bytes = encodeBlock([column("INT32")], [[7], [8]], { repeated: [0] });
    const head = headOf([column("INT32")]);
    expect(rowsOf(bytes, head)).toEqual([[7], [7]]);
    // One value for all rows that is one value for all rows, or one of a list.
    for (const inner of ["04010000000007", "05010000000100000000070000000100000000"]) {
      refused(Buffer.from(`${bytes.subarray(0, 21).toString("hex")}${inner}`, "hex"), head);
    }
    for (const encoding of [4, 5, 9, 2]) {
      const broken = Buffer.from(bytes);
      broken[bytes.length - 6] = encoding;
      refused(broken, head);
    }
    refused(encodeBlock([column("INT64")], [[7]]), head);
  });

  test("where the head names a column it has not", () => {
    for (const place of [1, 5, -2])
      refused(encodeBlock([column("INT32")], [[7]]), [{ name: "a", type: "INT32", place }]);
  });
});
