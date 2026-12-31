/** The sizes the server writes as text. */
import { expect, test } from "bun:test";
import { bytesOf } from "../../src/sizes";

test("a size is its bytes, and any other text is none", () => {
  expect(["511 B", "7.10 MB", "1.00 KB", "12.34 GB", "2 TB", "1.5 PB"].map(bytesOf)).toEqual([
    511, 7_100_000, 1_000, 12_340_000_000, 2_000_000_000_000, 1_500_000_000_000_000,
  ]);
  expect(["Unknown", "", "7.10", "7.10 MiB", "-1 B", " 1 B", "1  B", "1e3 B", null, 5].map(bytesOf)).toEqual(
    Array.from({ length: 10 }, () => undefined),
  );
});
