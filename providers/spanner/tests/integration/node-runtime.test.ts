/** The built bundle under Node.js: the entry loads no driver, the first open does, and a read answers exact numbers. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startSpanner, stopServers, table } from "../helpers/fake-spanner";
import { builtForNode, type NodeChild } from "../helpers/node-child";

const BOUND_MS = 120_000;
let child: NodeChild;
beforeAll(async () => {
  child = await builtForNode();
}, BOUND_MS);
afterAll(() => {
  child.remove();
  stopServers();
});

test(
  "the bundle opens a connection, reads, writes, changes the schema and closes",
  async () => {
    const fake = await startSpanner({
      looks: 1,
      answer: (sql) => {
        if (/database_dialect/i.test(sql)) return table({ v: "STRING" }, [["GOOGLE_STANDARD_SQL"]]);
        return sql.startsWith("SELECT")
          ? table({ i: "INT64", s: "STRING" }, [["9223372036854775807", "x"]])
          : undefined;
      },
    });
    const answer = await child.run(
      `const before = wireLoaded();
       const { handle } = await open();
       const after = wireLoaded();
       const rows = await run(handle, "SELECT i, s FROM T");
       await run(handle, "UPDATE T SET a = 1 WHERE true");
       await run(handle, "DROP TABLE T");
       await record.impl.close(handle, context());
       const other = await open("spannerpg").then(() => "opened", (error) => error.message);
       print({ bun: process.versions.bun ?? null, before, after, rows, other });`,
      fake.port,
    );
    expect(answer).toMatchObject({ bun: null, before: false, after: true, rows: [["9223372036854775807n", "x"]] });
    expect(answer.other).toContain("GoogleSQL dialect");
    expect(fake.written[0]).toBe("UPDATE T SET a = 1 WHERE true");
    expect(fake.changes.size).toBe(1);
    expect(fake.sessions.size).toBe(0);
  },
  BOUND_MS,
);
