/** Every function the two servers list is either a read or left out by name, and no read is one they do not list. */
import { expect, test } from "bun:test";
import { readsOf } from "../../src/functions";
import { refuseWrite } from "../../src/read-only";
import { VERSIONS } from "../helpers/captures";
import { overCaptures } from "../helpers/read";

const CASES = (["tree", "table"] as const).flatMap((dialect) =>
  VERSIONS[dialect].map((version) => ({ dialect, version })),
);
/** What is no plain read: these ask a service beside the database or read a file of the server. */
const LEFT_OUT = {
  tree: ["DATE_BIN", "FORECAST"],
  table: ["CLASSIFY", "FORECAST", "READ_TSFILE"],
} as const;
/** The functions the grammar of the table model has as rules of its own, and its window functions; no list names them. */
const OF_THE_GRAMMAR = [
  ...["COALESCE", "CUME_DIST", "DENSE_RANK", "FIRST_VALUE", "IF", "LAG", "LAST_VALUE", "LEAD", "NTH_VALUE", "NTILE"],
  ...["NULLIF", "PERCENT_RANK", "RANK", "ROW_NUMBER"],
];

test.each(CASES)("the $dialect model of $version", async ({ dialect, version }) => {
  const { rows } = await overCaptures(version, dialect, (read) => read.whole("SHOW FUNCTIONS", 1_000));
  const listed = rows.map(([name]) => String(name).toUpperCase());
  expect(listed.length).toBeGreaterThan(75);
  const reads = readsOf(dialect, version);
  const refused = listed.filter((name) => !reads.has(name)).sort();
  expect(refused).toEqual(LEFT_OUT[dialect].filter((name) => listed.includes(name)));
  expect([...reads].filter((name) => !listed.includes(name)).sort()).toEqual(dialect === "table" ? OF_THE_GRAMMAR : []);
  const from = dialect === "tree" ? "root.x" : "x";
  for (const name of listed) {
    for (const written of [name, name.toLowerCase()]) {
      const told = refuseWrite(`select ${written}(a) from ${from}`, dialect, version);
      expect([written, told === undefined]).toEqual([written, !refused.includes(name)]);
    }
  }
});
