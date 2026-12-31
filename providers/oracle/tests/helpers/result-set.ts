/** A result set as node-oracledb answers it, over rows a test holds. */
import type oracledb from "oracledb";

export interface HeldResultSet extends oracledb.ResultSet {
  /** The rows each fetch asked for. */
  readonly asked: number[];
  closes: number;
}

export function resultSet(metaData: readonly oracledb.Metadata[], rows: readonly unknown[][]): HeldResultSet {
  let at = 0;
  const set: HeldResultSet = {
    metaData,
    asked: [],
    closes: 0,
    getRows: async (count) => {
      set.asked.push(count);
      const read = rows.slice(at, at + count).map((row) => [...row]);
      at += read.length;
      return read;
    },
    close: async () => {
      set.closes += 1;
    },
  };
  return set;
}
