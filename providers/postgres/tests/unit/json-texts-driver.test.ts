/**
 * The texts of JSON cells over the real `pg` driver, against a local server that answers one scripted text: the session
 * tells a column's parser by the order the driver asks for parsers in, which the fake drivers of the other tests only
 * repeat, so only this test sees a driver that asks in another one.
 */
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { PostgresSession, type QueryResultSet } from "../../src/session";
import { openContext } from "../helpers/open-context";

/** One backend message: its type byte, its length and its body. */
function message(type: string, ...body: Buffer[]): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeInt32BE(Buffer.concat(body).length + 4, 1);
  return Buffer.concat([head, ...body]);
}
const int = (value: number, bytes: 2 | 4) => {
  const buffer = Buffer.alloc(bytes);
  buffer.writeIntBE(value, 0, bytes);
  return buffer;
};
const AUTHENTICATED = message("R", Buffer.alloc(4));
const READY = message("Z", Buffer.from("I"));
/** RowDescription: each column by its name and its type's oid. */
const columns = (...fields: [name: string, oid: number][]) =>
  message(
    "T",
    int(fields.length, 2),
    ...fields.flatMap(([name, oid]) => [Buffer.from(`${name}\0`), Buffer.alloc(6), int(oid, 4), Buffer.alloc(8)]),
  );
/** DataRow: each cell's text, or null. */
const row = (...cells: (string | null)[]) =>
  message(
    "D",
    int(cells.length, 2),
    ...cells.map((cell) =>
      cell === null ? int(-1, 4) : Buffer.concat([int(Buffer.byteLength(cell), 4), Buffer.from(cell)]),
    ),
  );
const done = (tag: string) => message("C", Buffer.from(`${tag}\0`));

const INT4 = 23;
const JSON_TYPE = 114;
const JSONB = 3802;

let server: Server | undefined;
const sockets = new Set<Socket>();

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

/** What the session answers for `statement`, sent to a server that answers it with `answer` and any other with nothing. */
async function answered(statement: string, answer: Buffer[]): Promise<QueryResultSet[]> {
  const listening = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    let pending: Buffer = Buffer.alloc(0);
    let started = false;
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, Buffer.from(chunk)]);
      // The startup message has no type byte; every later one opens with it.
      for (let at = started ? 1 : 0; pending.length >= at + 4; at = 1) {
        const size = at + pending.readInt32BE(at);
        if (pending.length < size) return;
        const text = pending.toString("utf8", at + 4, size - 1);
        const type = started ? String.fromCharCode(pending[0] ?? 0) : "startup";
        pending = pending.subarray(size);
        started = true;
        if (type === "startup") socket.write(Buffer.concat([AUTHENTICATED, READY]));
        else if (type === "Q")
          socket.write(Buffer.concat([...(text === statement ? answer : [done("SELECT 0")]), READY]));
      }
    });
  });
  server = listening;
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
  const { port } = listening.address() as AddressInfo;
  const session = new PostgresSession(
    openContext({ host: "db.example.test", port, user: "reader", password: randomUUID(), database: "app" }),
  );
  await session.connect();
  try {
    const result = await session.query(statement);
    return result.resultSets ?? [result];
  } finally {
    await session.disconnect();
  }
}

/** The texts each column of `set` holds, by the column's name. */
const textsOf = ({ fields, documents }: QueryResultSet) =>
  Object.fromEntries([...(documents ?? [])].map(([column, document]) => [fields[column], [...document.texts()]]));

test("each result's columns hold the texts of their own cells", async () => {
  const [first, second] = await answered("SELECT * FROM a; SELECT * FROM b", [
    columns(["id", INT4], ["doc", JSONB], ["kept", JSON_TYPE]),
    row("1", null, '{"n": 9007199254740993}'),
    row("2", '{"n": 1.00000000000000001}', "{}"),
    done("SELECT 2"),
    columns(["doc", JSON_TYPE], ["id", INT4]),
    row("[9007199254740995]", "3"),
    done("SELECT 1"),
  ]);
  expect(textsOf(first as QueryResultSet)).toEqual({
    doc: ['{"n": 1.00000000000000001}'],
    kept: ['{"n": 9007199254740993}', undefined],
  });
  expect(textsOf(second as QueryResultSet)).toEqual({ doc: ["[9007199254740995]"] });
});

test("an answer with more columns described than its results have holds no text, since none can be told whose it is", async () => {
  // What a rule's two reads add to a command: two row descriptions and one command tag, of which `pg` makes one result
  // with the columns of the last. Where those are none, the command has no result set and the SELECT's comes first.
  for (const last of [columns(), columns(["noted", JSONB])]) {
    // oxlint-disable-next-line no-await-in-loop -- each answer has the module's one fake server, closed below.
    const sets = await answered("INSERT INTO t VALUES (1); SELECT balance FROM accounts", [
      columns(["audit", JSONB]),
      row('{"audit": 9007199254740993}'),
      last,
      done("INSERT 0 1"),
      columns(["account", JSONB]),
      row('{"balance": 12345678901234567890.12}'),
      done("SELECT 1"),
    ]);
    expect(sets.at(-1)?.rows).toEqual([{ account: { balance: Number("12345678901234567890.12") } }]);
    expect(sets.map(textsOf)).toEqual(sets.map(() => ({})));
    for (const socket of sockets) socket.destroy();
    server?.close();
  }
});
