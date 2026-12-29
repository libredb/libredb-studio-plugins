/**
 * A Spanner in this process: a grpc-js server on a loopback port over the package's own descriptor. It holds sessions,
 * transactions with what they would write, and schema changes, so a test counts what is there afterwards and not what
 * the package says. A script loses an answer before or after the call was carried out, holds one back or refuses it.
 */
import {
  Metadata,
  Server,
  ServerCredentials,
  type ServerUnaryCall,
  type ServerWritableStream,
  type sendUnaryData,
} from "@grpc/grpc-js";
import { fromJSON, type ServiceDefinition } from "@grpc/proto-loader";
import { SPANNER_DESCRIPTOR } from "../../src/proto/descriptor";
import { type RpcName, RPCS } from "../../src/rpc";

/** A value as protobufjs' own `struct.proto` spells one. */
export type Value =
  | { readonly nullValue: 0 }
  | { readonly stringValue: string }
  | { readonly numberValue: number }
  | { readonly boolValue: boolean }
  | { readonly listValue: { readonly values: readonly Value[] } }
  | { readonly structValue: { readonly fields: Readonly<Record<string, Value>> } };

export function value(from: unknown): Value {
  if (from === null || from === undefined) return { nullValue: 0 };
  if (typeof from === "number") return { numberValue: from };
  if (typeof from === "boolean") return { boolValue: from };
  if (Array.isArray(from)) return { listValue: { values: from.map(value) } };
  return { stringValue: String(from) };
}

export interface FieldType {
  readonly code: string;
  readonly type_annotation?: string;
  readonly array_element_type?: FieldType;
  readonly struct_type?: { readonly fields: readonly Field[] };
  readonly proto_type_fqn?: string;
}
export interface Field {
  readonly name: string;
  readonly type: FieldType;
}

export interface FakePart {
  readonly metadata?: { readonly row_type: { readonly fields: readonly Field[] } };
  readonly values?: readonly Value[];
  readonly chunked_value?: boolean;
  readonly stats?: { readonly row_count_exact: string };
}

/** The answer of a query in one part: `columns` by name and type code, and rows of plain values. */
export function table(columns: Readonly<Record<string, string>>, rows: readonly (readonly unknown[])[]): FakePart[] {
  const fields = Object.entries(columns).map(([name, code]) => ({ name, type: { code } }));
  return [{ metadata: { row_type: { fields } }, values: rows.flat().map(value) }];
}

/** A refusal: a gRPC code, its words and the trailers beside them. */
export interface Refusal {
  readonly status: number;
  readonly details?: string;
  readonly trailers?: Readonly<Record<string, string | Buffer>>;
}

/** What happens to one call: refused, or its answer lost before or after it was carried out. */
export type Fate = Refusal | { readonly lose: "before" | "after" } | undefined;

export interface Received {
  readonly name: RpcName;
  // oxlint-disable-next-line typescript/no-explicit-any -- a test reads the decoded request by member.
  readonly request: any;
  readonly metadata: Readonly<Record<string, unknown>>;
  /** How long the call may still take, in milliseconds. */
  readonly timeLeft: number;
}

/** An answer of a statement: parts, or a refusal; `hold` keeps the stream open behind what came before it. */
export type Answer = readonly (FakePart | Refusal | "hold")[];

export interface Script {
  /** What becomes of the nth call of a name, counted from 1, before it is carried out. */
  readonly fate?: (name: RpcName, nth: number, received: Received) => Fate | Promise<Fate>;
  readonly answer?: (sql: string, received: Received) => Answer | undefined;
  /** How long each message is on its way, in each direction. */
  readonly wayMs?: number;
  /** How many looks find a schema change running; without a number it runs until it is cancelled. */
  readonly looks?: number;
  /** Whether a change of the schema heeds a cancel. */
  readonly heedsCancel?: boolean;
  readonly ddl?: readonly string[];
  readonly credentials?: ServerCredentials;
}

interface Transaction {
  readonly session: string;
  readonly writes: string[];
  state: "open" | "committed" | "rolled back";
}

interface Change {
  readonly statement: string;
  looked: number;
  done: boolean;
  error: { readonly code: number; readonly message: string } | null;
}

const LOST: Refusal = { status: 14, details: "Connection dropped" };
const running: Server[] = [];

/** Stops every server a test started. */
export function stopServers(): void {
  for (const server of running.splice(0)) server.forceShutdown();
}

export function services(): ServiceDefinition {
  const loaded = fromJSON(SPANNER_DESCRIPTOR, { keepCase: true, longs: String, enums: String, defaults: true });
  return Object.fromEntries(
    (Object.keys(RPCS) as RpcName[]).map((name) => {
      const method = (loaded[RPCS[name].service] as ServiceDefinition)[name];
      if (method === undefined) throw new Error(`the descriptor has no ${name}`);
      return [name, method];
    }),
  );
}

export class FakeSpanner {
  readonly received: Received[] = [];
  readonly sessions = new Map<string, { readonly role: string }>();
  readonly transactions = new Map<string, Transaction>();
  readonly changes = new Map<string, Change>();
  /** The statements whose writes were committed, in order. */
  readonly written: string[] = [];
  /** How many streams the client ended before the server did. */
  cancelled = 0;
  port = 0;
  private readonly counts = new Map<RpcName, number>();
  private readonly streams = new Map<string, Set<() => void>>();
  private made = 0;

  constructor(readonly script: Script) {}

  /** Whether the connection's open is over; its calls are counted apart. */
  isOpen = false;
  private readonly opening = new Map<RpcName, number>();

  /** Forgets what the open asked, and leaves the session it made. */
  begin(): void {
    for (const [name, count] of this.counts) this.opening.set(name, count);
    this.received.length = 0;
    this.cancelled = 0;
    this.isOpen = true;
  }

  before(name: RpcName): number {
    return this.opening.get(name) ?? 0;
  }

  /** How often a call of this name arrived. */
  count(name: RpcName): number {
    return this.received.filter((each) => each.name === name).length;
  }

  /** The transactions nobody ended. */
  get open(): number {
    return [...this.transactions.values()].filter(({ state }) => state === "open").length;
  }

  async receive(
    name: RpcName,
    call: ServerUnaryCall<object, object> | ServerWritableStream<object, object>,
  ): Promise<{ received: Received; fate: Fate }> {
    const timeLeft = Number(call.getDeadline()) - Date.now();
    if (this.script.wayMs !== undefined) await Bun.sleep(this.script.wayMs);
    const nth = (this.counts.get(name) ?? 0) + 1;
    this.counts.set(name, nth);
    const { request, metadata } = call;
    const received: Received = { name, request, metadata: metadata.getMap(), timeLeft };
    this.received.push(received);
    return { received, fate: await this.script.fate?.(name, nth, received) };
  }

  /** Carries a unary call out and answers it, or refuses it. */
  carryOut(name: RpcName, request: Received["request"]): object | Refusal {
    switch (name) {
      case "CreateSession": {
        this.made += 1;
        const session = `${request.database}/sessions/s${this.made}`;
        this.sessions.set(session, { role: request.session?.creator_role ?? "" });
        return { name: session };
      }
      case "DeleteSession":
        if (!this.sessions.delete(request.name)) return noSession(request.name);
        this.endStreams(request.name);
        for (const each of this.transactions.values()) {
          if (each.session === request.name && each.state === "open") each.state = "rolled back";
        }
        return {};
      case "BeginTransaction": {
        if (!this.sessions.has(request.session)) return noSession(request.session);
        const id = Buffer.from(`t${this.transactions.size + 1}`);
        this.transactions.set(String(id), { session: request.session, writes: [], state: "open" });
        return { id };
      }
      case "Commit": {
        const transaction = this.transactions.get(String(request.transaction_id));
        if (transaction === undefined) return { status: 5, details: "Transaction not found" };
        if (transaction.state === "rolled back") return { status: 9, details: "The transaction was rolled back" };
        if (transaction.state === "open") this.written.push(...transaction.writes);
        transaction.state = "committed";
        return { commit_timestamp: { seconds: "1", nanos: 0 } };
      }
      case "Rollback": {
        const transaction = this.transactions.get(String(request.transaction_id));
        if (transaction?.state === "open") transaction.state = "rolled back";
        return {};
      }
      case "GetDatabaseDdl":
        return { statements: this.script.ddl ?? [] };
      case "UpdateDatabaseDdl": {
        const operation = `${request.database}/operations/${request.operation_id}`;
        if (this.changes.has(operation)) return { status: 6, details: "Operation already exists" };
        this.changes.set(operation, { statement: request.statements[0], looked: 0, done: false, error: null });
        return { name: operation, done: false };
      }
      case "GetOperation": {
        const change = this.changes.get(request.name);
        if (change === undefined) return { status: 5, details: "Operation not found" };
        change.looked += 1;
        if (this.script.looks !== undefined && change.looked > this.script.looks) change.done = true;
        return { name: request.name, done: change.done, ...(change.error === null ? {} : { error: change.error }) };
      }
      case "CancelOperation": {
        const change = this.changes.get(request.name);
        if (change !== undefined && !change.done && this.script.heedsCancel !== false) {
          change.done = true;
          change.error = { code: 1, message: "Operation cancelled" };
        }
        return {};
      }
      default:
        return { status: 12, details: name };
    }
  }

  /** Answers a statement part by part. A write is held in its transaction until the commit. */
  async stream(call: ServerWritableStream<object, object>): Promise<void> {
    const { request } = call as { request: Received["request"] };
    const { received, fate } = await this.receive("ExecuteStreamingSql", call);
    const refuse = (refusal: Refusal): void => void call.emit("error", asError(refusal));
    if (call.cancelled) return;
    if (fate !== undefined && "status" in fate) return refuse(fate);
    if (fate?.lose === "before") return refuse(LOST);
    if (!this.sessions.has(request.session)) return refuse(noSession(request.session));
    const id = request.transaction?.id;
    const transaction = id === undefined || id.length === 0 ? undefined : this.transactions.get(String(id));
    if (transaction !== undefined && transaction.state !== "open") {
      return refuse({ status: 9, details: "The transaction is over" });
    }
    if (fate?.lose === "after") {
      transaction?.writes.push(request.sql);
      return refuse(LOST);
    }
    const answer = this.script.answer?.(request.sql, received) ?? defaultAnswer(transaction !== undefined);
    if (this.script.wayMs !== undefined) await Bun.sleep(this.script.wayMs);
    for (const part of answer) {
      if (call.cancelled) return;
      if (part === "hold") {
        const open = this.streams.get(request.session) ?? new Set();
        this.streams.set(
          request.session,
          open.add(() => refuse({ status: 1, details: "Session deleted" })),
        );
        return;
      }
      if ("status" in part) return refuse(part);
      // oxlint-disable-next-line no-await-in-loop -- a part waits until the client took the one before it.
      if (!call.write(part)) await new Promise<void>((resolve) => void call.once("drain", resolve));
    }
    transaction?.writes.push(request.sql);
    call.end();
  }

  private endStreams(session: string): void {
    for (const end of this.streams.get(session) ?? []) end();
    this.streams.delete(session);
  }
}

const noSession = (name: string): Refusal => ({ status: 5, details: `Session not found: ${name}` });
const defaultAnswer = (isWrite: boolean): Answer =>
  isWrite
    ? [{ metadata: { row_type: { fields: [] } }, stats: { row_count_exact: "1" } }]
    : table({ n: "INT64" }, [["1"]]);

function asError({ status, details = "", trailers = {} }: Refusal) {
  const metadata = new Metadata();
  for (const [name, each] of Object.entries(trailers)) metadata.set(name, each);
  return { code: status, details, metadata };
}

/** Starts a server on a free port of this machine, until `stopServers`. */
export async function startSpanner(script: Script = {}): Promise<FakeSpanner> {
  const fake = new FakeSpanner(script);
  const unary =
    (name: RpcName) =>
    async (call: ServerUnaryCall<object, object>, callback: sendUnaryData<object>): Promise<void> => {
      const { fate } = await fake.receive(name, call);
      const answer =
        fate === undefined || ("lose" in fate && fate.lose === "after") ? fake.carryOut(name, call.request) : {};
      if (script.wayMs !== undefined) await Bun.sleep(script.wayMs);
      if (fate !== undefined && "status" in fate) return callback(asError(fate));
      if (fate?.lose === "before") return callback(asError(LOST));
      if (fate?.lose === "after") return callback(asError(LOST));
      if ("status" in answer) return callback(asError(answer as Refusal));
      callback(null, answer);
    };
  const server = new Server({ "grpc.max_send_message_length": -1, "grpc.max_receive_message_length": -1 });
  const handlers = Object.fromEntries((Object.keys(RPCS) as RpcName[]).map((name) => [name, unary(name)]));
  server.addService(services(), {
    ...handlers,
    ExecuteStreamingSql: (call: ServerWritableStream<object, object>): void => {
      call.on("error", () => undefined);
      call.on("cancelled", () => (fake.cancelled += 1));
      void fake.stream(call);
    },
  });
  fake.port = await new Promise<number>((resolve, reject) =>
    server.bindAsync("127.0.0.1:0", script.credentials ?? ServerCredentials.createInsecure(), (error, bound) =>
      error ? reject(error) : resolve(bound),
    ),
  );
  running.push(server);
  return fake;
}
