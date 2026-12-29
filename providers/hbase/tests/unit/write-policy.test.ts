import { expect, test } from "bun:test";
import { HBASE_COMMANDS } from "../../src/command";
import { hbaseProviderImpl } from "../../src/provider";
import { refuseWrite } from "../../src/write-policy";
import { callContext, openContext, refusalOf } from "../helpers/served";
import { readAll, startServer } from "../helpers/session";

const SENTENCE = "This connection is read-only: put and deleteall are refused. Nothing was sent.";

test("the commands that write are refused on a read-only connection, and no other", () => {
  for (const [name, command] of Object.entries(HBASE_COMMANDS)) {
    const writes = name === "put" || name === "deleteall";
    expect(command.writes).toBe(writes);
    expect(refuseWrite(command, true)).toBe(writes ? SENTENCE : undefined);
    expect(refuseWrite(command, false)).toBeUndefined();
  }
});

test("either way a connection is read-only, a write reaches no server and a read does", async () => {
  const server = await startServer();
  server.seed("orders", "r", "d:q", "v");
  const impl = hbaseProviderImpl();
  // The record itself, since the host lets no write of a read-only open come this far.
  for (const policy of [{ readOnly: true }, { refuseWrites: true }]) {
    // oxlint-disable-next-line no-await-in-loop -- one connection after another.
    const { handle } = await impl.open(openContext(server.port, { policy }));
    const execute = async (statement: string) =>
      impl.console?.execute?.(handle, { statement, page: { limit: 10, offset: 0 } }, callContext());
    for (const text of ["put 'orders', 'r', 'd:q', 'w'", "deleteall 'orders', 'r'", "deleteall 'orders', 'r', 'd:q'"]) {
      // oxlint-disable-next-line no-await-in-loop -- one write after another.
      expect(await refusalOf(execute(text))).toEqual({
        kind: "refused-before-send",
        outcome: "not-sent",
        message: SENTENCE,
      });
    }
    // oxlint-disable-next-line no-await-in-loop -- the read comes after the writes.
    const answer = await execute("get 'orders', 'r'");
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect((await readAll(answer as NonNullable<typeof answer>)).rows).toHaveLength(1);
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await impl.close(handle, callContext());
  }
  expect(server.writes()).toBe(0);
});
