/**
 * Writes the replies the package's tests replay: a server's answers to the package's own calls, as they came. The
 * handles of sessions and operations are zeroed, since each names one; nothing else is changed and nothing is added.
 * Beside a reply that is a refusal stand the server's words, so that a reader sees them. The names of the server's own
 * functions go into a list of their own.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exactly } from "../../src/objects";
import { TYPE, decodeReply, encodeCall } from "../../src/thrift/codec";
import {
  type Call,
  closeImpalaOperation,
  closeOperation,
  closeSession,
  fetchResults,
  getColumns,
  getInfo,
  getOperationStatus,
  getResultSetMetadata,
  getSchemas,
  getTables,
  INFO,
  openSession,
  type OperationHandle,
  type OperationAnswer,
  executeStatement,
  type SessionHandle,
  type OperationStatusAnswer,
  STATE,
  succeeded,
} from "../../src/thrift/messages";
import { connect, type ThriftTransport } from "../../src/transport";
import { endpointAt, LOOPBACK_EGRESS } from "../helpers/endpoint";
import { opened } from "../helpers/served";
import { engineOf } from "./seed";
import type { LiveServer } from "./servers";

const DIRECTORY = join(import.meta.dir, "..", "fixtures");
const VERSIONS = { hive: "hive-4.2.1", impala: "impala-4.5.3", kyuubi: "kyuubi-1.13.0" } as const;

/** Statements whose failures differ in form: a syntax error, a missing table, a missing column, a failure as it runs. */
const REFUSED = {
  "a syntax error": "SELECT id\nFROM shop.orders)",
  "no such table": "SELECT * FROM shop.nope",
  "no such column": "SELECT id,\n  nope FROM shop.orders",
  "no such function": "SELECT nope(1)",
  "a table that is there": "CREATE TABLE shop.orders (id INT)",
};

export interface CapturedReply {
  readonly call: string;
  readonly statement?: string;
  /** The words of a refusal. */
  readonly message?: string;
  /** The message in hexadecimal digits. */
  readonly reply: string;
}

class Recorder {
  readonly replies: Record<string, CapturedReply> = {};
  private readonly identifiers: Buffer[] = [];

  constructor(
    private readonly transport: ThriftTransport,
    private readonly signal: AbortSignal,
  ) {}

  async send<Answer>(call: Call<Answer>, name?: string, statement?: string): Promise<Answer> {
    const request = encodeCall(call.name, 1, [[1, TYPE.struct, call.request]]);
    const reply = Buffer.from(await this.transport.call(request, this.signal));
    const answer = decodeReply(reply, call.name, 1).struct(0);
    if (answer === undefined) throw new Error(`${call.name} was not answered`);
    const read = call.read(answer);
    this.remember(read);
    if (name !== undefined) {
      const { status, state, failure } = read as Partial<OperationStatusAnswer>;
      const refused = state === STATE.error ? failure : status;
      const message = refused === undefined || succeeded(refused) ? undefined : refused.message;
      this.replies[name] = {
        call: call.name,
        ...(statement === undefined ? {} : { statement }),
        ...(message === undefined ? {} : { message }),
        reply: this.withoutHandles(reply).toString("hex"),
      };
    }
    return read;
  }

  private remember(answer: unknown): void {
    const { session, operation } = answer as { session?: SessionHandle; operation?: OperationHandle };
    for (const handle of [session, operation]) {
      if (handle !== undefined) this.identifiers.push(handle.guid, handle.secret);
    }
  }

  private withoutHandles(reply: Buffer): Buffer {
    for (const identifier of this.identifiers) {
      for (let at = reply.indexOf(identifier); at !== -1; at = reply.indexOf(identifier, at + 1)) {
        reply.fill(0, at, at + identifier.length);
      }
    }
    return reply;
  }
}

/** The handle of a started operation; a refused one has been recorded by then. */
async function ended(recorder: Recorder, { operation }: OperationAnswer, name: string, statement: string) {
  if (operation === undefined) return undefined;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- each turn asks for the state after the last.
    const { state } = await recorder.send(getOperationStatus(operation));
    if (state !== STATE.initialized && state !== STATE.running && state !== STATE.pending) {
      // oxlint-disable-next-line no-await-in-loop -- the last state, which is recorded.
      await recorder.send(getOperationStatus(operation), `${name}: status`, statement);
      return state === STATE.finished ? operation : undefined;
    }
    // oxlint-disable-next-line no-await-in-loop -- the wait between two questions.
    await Bun.sleep(100);
  }
}

export async function capture({ product, binaryPort }: LiveServer): Promise<void> {
  const signal = AbortSignal.timeout(120_000);
  const engine = engineOf(product);
  const transport = await connect(endpointAt(binaryPort, { user: "alice" }, { engine }), LOOPBACK_EGRESS, signal);
  const recorder = new Recorder(transport, signal);
  const configuration: Record<string, string> =
    engine === "hive" ? { "set:hiveconf:hive.resultset.use.unique.column.names": "false" } : {};
  const { session } = await recorder.send(openSession("alice", configuration), "open");
  if (session === undefined) throw new Error("no session was opened");
  await recorder.send(getInfo(session, INFO.product), "product");
  await recorder.send(getInfo(session, INFO.version), "version");
  const lists = {
    databases: getSchemas(session, "%"),
    relations: getTables(session, "shop"),
    "columns of types": getColumns(session, "shop", "types"),
    "columns of orders": getColumns(session, "shop", "orders"),
    "columns of a_b": getColumns(session, "shop", exactly("a_b")),
  };
  for (const [name, call] of Object.entries(lists)) {
    // oxlint-disable-next-line no-await-in-loop -- one call follows another on a session.
    const { operation } = await recorder.send(call);
    if (operation === undefined) throw new Error(`${name} was refused`);
    // oxlint-disable-next-line no-await-in-loop -- one call follows another on a session.
    await recorder.send(fetchResults(operation, 1_000), name);
    // oxlint-disable-next-line no-await-in-loop -- one call follows another on a session.
    await recorder.send(closeOperation(operation));
  }
  const statements = {
    types: "SELECT * FROM shop.types ORDER BY i",
    nothing: "SELECT id FROM shop.orders WHERE id < 0",
    ...REFUSED,
  };
  for (const [name, statement] of Object.entries(statements)) {
    // oxlint-disable-next-line no-await-in-loop -- one call follows another on a session.
    const started = await recorder.send(executeStatement(session, statement, 60), `${name}: start`, statement);
    // oxlint-disable-next-line no-await-in-loop -- one call follows another on a session.
    const operation = await ended(recorder, started, name, statement);
    if (operation === undefined) continue;
    // oxlint-disable-next-line no-await-in-loop -- one call follows another on a session.
    await recorder.send(getResultSetMetadata(operation), `${name}: columns`);
    // oxlint-disable-next-line no-await-in-loop -- one call follows another on a session.
    await recorder.send(fetchResults(operation, 100), `${name}: rows`);
    // oxlint-disable-next-line no-await-in-loop -- one call follows another on a session.
    await recorder.send(closeOperation(operation));
  }
  await written(recorder, session, engine);
  await recorder.send(closeSession(session), "close");
  transport.close();
  const directory = join(DIRECTORY, VERSIONS[product]);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "replies.json"), `${JSON.stringify(recorder.replies, undefined, 2)}\n`);
  const names = await functions(binaryPort, engine);
  writeFileSync(join(directory, "functions.txt"), `${names.join("\n")}\n`);
  const count = Object.keys(recorder.replies).length;
  console.log(`      wrote ${count} replies and ${names.length} functions of ${VERSIONS[product]}`);
}

/** The names of the server's own functions, each once. Impala lists its aggregates and its analytic functions apart. */
async function functions(port: number, engine: "hive" | "impala"): Promise<string[]> {
  const connection = engine === "impala" ? { thriftAuth: "none", password: "" } : {};
  const hive = await opened(port, { engine, connection });
  const names = new Set<string>();
  const kinds = engine === "hive" ? [""] : ["", "AGGREGATE ", "ANALYTIC "];
  for (const kind of kinds) {
    // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
    const rows = await hive.rows(`SHOW ${kind}FUNCTIONS${engine === "hive" ? "" : " IN _impala_builtins"}`);
    // Impala's second column is the signature.
    for (const row of rows) names.add(engine === "hive" ? String(row[0]) : String(row[1]).replace(/\(.*/, ""));
  }
  await hive.close();
  // A name with a point is a function the check made.
  return [...names].filter((name) => !name.includes(".")).toSorted();
}

/** A write, whose row count each product says elsewhere. */
async function written(recorder: Recorder, session: SessionHandle, engine: "hive" | "impala"): Promise<void> {
  const statement = "INSERT INTO shop.a_b VALUES (1), (2)";
  const started = await recorder.send(executeStatement(session, statement, 60), "a write: start", statement);
  const operation = await ended(recorder, started, "a write", statement);
  if (operation === undefined) throw new Error("the write was refused");
  await recorder.send(
    engine === "impala" ? closeImpalaOperation(operation) : closeOperation(operation),
    "a write: close",
  );
}
