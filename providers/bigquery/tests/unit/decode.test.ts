/**
 * BigQuery's cell decoding: INT64 kept as text, FLOAT, BOOL and TIMESTAMP converted, repeated and nested records.
 *
 * The decodeCell titles of Studio's legacy tests (tests/unit/db/bigquery/decode.test.ts at 99045ca7a). The file's
 * dry-run explain titles tested Studio's explain strategy, whose drawing is now the package's plan renderer, held by
 * ./plan.test.ts, and its jobLocation titles move with the provider record that holds jobLocation.
 */
import { describe, expect, test } from "bun:test";
import { decodeCell } from "../../src/transport";

describe("bigquery decodeCell", () => {
  test("scalars keep INT64 as string and convert FLOAT, BOOL, TIMESTAMP", () => {
    expect(decodeCell({ name: "i", type: "INTEGER" }, "9007199254740993")).toBe("9007199254740993");
    expect(decodeCell({ name: "f", type: "FLOAT" }, "1.5")).toBe(1.5);
    expect(decodeCell({ name: "b", type: "BOOLEAN" }, "true")).toBe(true);
    expect(decodeCell({ name: "t", type: "TIMESTAMP" }, "1767323045678000")).toBe("2026-01-02T03:04:05.678Z");
    expect(decodeCell({ name: "n", type: "STRING" }, null)).toBeNull();
  });

  test("repeated and nested records", () => {
    const field = {
      name: "st",
      type: "RECORD",
      mode: "REPEATED" as const,
      fields: [
        { name: "s", type: "STRING" },
        { name: "xs", type: "INTEGER", mode: "REPEATED" as const },
      ],
    };
    const wire = [{ v: { f: [{ v: "a" }, { v: [{ v: "1" }, { v: "2" }] }] } }];
    expect(decodeCell(field, wire)).toEqual([{ s: "a", xs: ["1", "2"] }]);
  });
});

test("very many structs whose member's name is a number take little more memory than others", async () => {
  // Made member by member, they do not fit the child, and would take their memory from this process.
  const { outputs } = await Bun.build({
    entrypoints: [`${import.meta.dir}/../helpers/number-key-maps.ts`],
    target: "node",
  });
  const child = Bun.spawn(["node", "--max-old-space-size=96", "--input-type=module", "-"], {
    stdin: outputs[0]!,
    stderr: "ignore",
    timeout: 20_000,
  });
  expect(await new Response(child.stdout).text()).toBe('{"structs":20000,"last":{"1000":"1"}}');
});
