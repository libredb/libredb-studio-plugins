/**
 * mysql2's callback connection as the package reads a caller's statement through it, over a test's promise connection:
 * the commands its `query` and `execute` answer tell of the answer the test gives, as mysql2's own commands tell of a
 * server's. How a large answer waits for its reader is held over the real driver, in
 * tests/integration/rows-as-asked.test.ts.
 */
import { EventEmitter } from "node:events";

/** What a test's promise connection answers a statement with: mysql2's rows and fields. */
type Answer = readonly [rows: unknown, fields?: unknown];

/** The promise connection a fake callback connection answers through. */
export interface FakePromiseConnection {
  query(statement: never): Promise<unknown>;
  execute(statement: never, params: never): Promise<unknown>;
}

/** Tells of `answer` as mysql2 does: each result's columns, then its rows, an OK packet after no columns. */
function tell(command: EventEmitter, [rows, fields]: Answer): void {
  const isList = Array.isArray(fields) && fields.some((each) => each === undefined || Array.isArray(each));
  const results = isList ? (rows as unknown[]) : [rows];
  for (const [index, result] of results.entries()) {
    if (!Array.isArray(result)) {
      command.emit("fields", undefined);
      command.emit("result", result);
      continue;
    }
    command.emit("fields", (isList ? (fields as unknown[])[index] : fields) ?? []);
    for (const row of result) command.emit("result", row);
  }
}

function commandOf(answer: Promise<unknown>): EventEmitter {
  const command = new EventEmitter();
  void answer
    .then(
      (told) => tell(command, told as Answer),
      (error: unknown) => command.emit("error", error),
    )
    .then(() => command.emit("end"));
  return command;
}

/** The callback connection under `connection()`, whose own `query` and `execute` answer each statement. */
export function fakeCore(connection: () => FakePromiseConnection) {
  return Object.assign(new EventEmitter(), {
    query: (statement: unknown) => commandOf(connection().query(statement as never)),
    execute: (statement: unknown, params: unknown) =>
      commandOf(connection().execute(statement as never, params as never)),
    stream: { pause: () => {}, resume: () => {}, destroy: () => {}, bytesRead: 0 },
    config: { jsonStrings: false },
    serverStatus: 0,
  });
}
