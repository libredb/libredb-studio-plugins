/**
 * `pg`'s query class for the package's fake drivers, whose clients answer a statement with rows of their own and speak no
 * protocol. The session sends a caller's statement as an object of this class and takes its rows one by one, as the real
 * driver hands them over; `answersQueries` has a fake client answer such an object with what it answers its text with.
 *
 * A fake's rows count no byte, so its answer is held whole up to the 10,000 rows of a row queue. What becomes of a larger
 * one is read over the real driver (tests/integration/rows-as-asked.test.ts).
 */
import { EventEmitter } from "node:events";
import type { QueryConfig } from "pg";

/**
 * One result of a fake client under `rowMode: "array"`: each row holds its values in the order of `fields`. They are
 * values as they come, so what reads a cell (`_parsers`) answers it as it is.
 */
interface FakeArrayResult {
  rows: unknown[][];
  fields?: readonly unknown[];
  _parsers?: readonly ((value: unknown) => unknown)[];
}

/** How a fake client answers a statement. */
type FakeSend = (statement: never, values?: never) => Promise<unknown>;

/** The connection of a fake client, as far as the session listens on it: no stream is ever read on it. */
export function fakeConnection(): EventEmitter & { readonly stream: EventEmitter; attachListeners(): void } {
  return Object.assign(new EventEmitter(), { stream: new EventEmitter(), attachListeners: () => {} });
}

export class FakeQuery extends EventEmitter {
  _result: FakeArrayResult = { rows: [] };

  constructor(
    readonly statement: QueryConfig,
    readonly values: unknown[] | undefined,
    private readonly callback: (error: unknown, answer?: unknown) => void,
  ) {
    super();
  }

  handleRowDescription({ fields }: { readonly fields: readonly unknown[] }): void {
    this._result.fields = fields;
    this._result._parsers = fields.map(() => (value) => value);
  }

  /** The session takes the rows in place of the driver. */
  handleDataRow(_row: { readonly length: number; readonly fields: unknown[] }): void {}

  /** Hands over what `answered` settles with, in the driver's own steps. */
  async give(answered: Promise<unknown>): Promise<void> {
    let answer: unknown;
    try {
      answer = await answered;
    } catch (error) {
      this.callback(error);
      return;
    }
    const results = ([answer].flat() as FakeArrayResult[]).map((given) => {
      this._result = { ...given, rows: [] };
      this.handleRowDescription({ fields: given.fields ?? [] });
      for (const cells of given.rows) this.handleDataRow({ length: 0, fields: cells });
      return this._result;
    });
    this.callback(null, Array.isArray(answer) ? results : results[0]);
  }
}

const answering = new WeakSet<FakeSend>();

/** `client` on a connection, whose `query` answers a `FakeQuery` as it answers that query's statement and values. */
export function answersQueries<Client extends object>(client: Client): Client {
  const fake = client as { connection?: object; query: (statement: unknown, values?: unknown) => unknown };
  fake.connection ??= fakeConnection();
  const send = fake.query;
  if (answering.has(send as FakeSend)) return client;
  fake.query = (statement, values) => {
    if (!(statement instanceof FakeQuery)) return send.call(client, statement, values);
    void statement.give(send.call(client, statement.statement, statement.values) as Promise<unknown>);
    return statement;
  };
  answering.add(fake.query as FakeSend);
  return client;
}
