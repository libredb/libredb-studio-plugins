/**
 * A SurrealDB in this process: a grpc-js server on a loopback port that Docker is not needed for. Each call is
 * recorded as it arrived, metadata included, and answered by the script a test hands in.
 */
import {
  type Metadata,
  Server,
  ServerCredentials,
  type ServerUnaryCall,
  type ServerWritableStream,
  type sendUnaryData,
} from "@grpc/grpc-js";
import type { WireResponse } from "../../src/frames";
import { allowlistedServices } from "../../src/grpc-client";
import type { WireValue } from "../../src/wire-value";

/** A gRPC status a server ends a call with. */
export class Status {
  constructor(
    readonly code: number,
    readonly details = "",
  ) {}
}

export interface Received {
  readonly call: "GetCapabilities" | "Query";
  readonly text: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

/** What a server does next in an answer: a frame, a status, a wait, or nothing more without an end. */
export type Step = WireResponse | Status | number | "hold";

export interface Script {
  readonly version?: string | Status;
  readonly query?: (received: Received) => readonly Step[];
  readonly credentials?: ServerCredentials;
}

export interface FakeServer {
  readonly port: number;
  /** The Query calls, and the GetCapabilities under its own name. */
  readonly received: Received[];
  /** How many Query calls the client ended before the server did. */
  cancelled(): number;
}

const running: Server[] = [];

/** Stops every server a test started. */
export function stopServers(): void {
  for (const server of running.splice(0)) server.forceShutdown();
}

/** Listens on a free port of this machine, until `stopServers`. */
export async function adoptServer(server: Server, credentials: ServerCredentials): Promise<number> {
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync("127.0.0.1:0", credentials, (error, bound) => (error ? reject(error) : resolve(bound))),
  );
  running.push(server);
  return port;
}

function metadataOf(metadata: Metadata): Record<string, unknown> {
  const kept = Object.entries(metadata.getMap()).filter(([name]) => /^(?:authorization$|surreal-)/.test(name));
  return Object.fromEntries(kept);
}

export const int = (value: number): WireValue => ({ value: "int64", int64: String(value) });
export const text = (value: string): WireValue => ({ value: "string", string: value });
export const NONE: WireValue = { value: "none", none: {} } as WireValue;
export const list = (...values: readonly WireValue[]): WireValue => ({ value: "array", array: { values } });
export const record = (members: Readonly<Record<string, WireValue>>): WireValue => ({
  value: "object",
  object: { items: Object.entries(members).map(([key, value]) => ({ key, value })) },
});

const values = (each: readonly WireValue[]) => ({ payload: "values", values: { values: each } });

/** The frames of an answer, each made by the name the protocol gives it. */
export const begin = (statements: number): WireResponse => ({ frame: "begin", begin: { statement_count: statements } });
export const end = (results: number): WireResponse => ({ frame: "end", end: { result_count: results } });
export const one = (index: number, value: WireValue): WireResponse => ({
  frame: "batch",
  batch: { query_index: index, kind: "QUERY_RESPONSE_KIND_SINGLE", ...values([value]) },
});
export const rows = (index: number, each: readonly WireValue[], { last = true, part = 0 } = {}): WireResponse => ({
  frame: "batch",
  batch: {
    query_index: index,
    batch_index: String(part),
    kind: last ? "QUERY_RESPONSE_KIND_BATCHED_FINAL" : "QUERY_RESPONSE_KIND_BATCHED",
    ...values(each),
  },
});
export const failed = (index: number, message: string, more: object = {}): WireResponse => ({
  frame: "batch",
  batch: { query_index: index, kind: "QUERY_RESPONSE_KIND_BATCHED_FINAL", error: { message, ...more } },
});

/** The whole answer of statements that each answer `answers` in their order. */
export function whole(...answers: readonly (WireValue | readonly WireValue[])[]): WireResponse[] {
  const frames = answers.map((answer, index) =>
    "value" in answer ? one(index, answer) : rows(index, answer as readonly WireValue[]),
  );
  return [begin(answers.length), ...frames, end(answers.length)];
}

/** An answer inside the block a read-only connection sends around a text. */
export const inBlock = (...answers: readonly (WireValue | readonly WireValue[])[]): WireResponse[] =>
  whole(NONE, ...answers, NONE);

/** Answers `steps`, and calls `ends` before the server ends its answer. */
async function answer(
  call: ServerWritableStream<object, object>,
  steps: readonly Step[],
  ends: () => void,
): Promise<void> {
  for (const step of steps) {
    if (call.cancelled) return;
    if (step === "hold") return;
    if (typeof step === "number") {
      // oxlint-disable-next-line no-await-in-loop -- the steps of one answer follow each other.
      await new Promise((resolve) => setTimeout(resolve, step));
    } else if (step instanceof Status) {
      ends();
      call.emit("error", { code: step.code, details: step.details });
      return;
    } else if (!call.write(step)) {
      // oxlint-disable-next-line no-await-in-loop -- the next message waits until the client took this one.
      await new Promise<void>((resolve) => {
        const goOn = (): void => {
          call.off("drain", goOn);
          call.off("cancelled", goOn);
          resolve();
        };
        call.on("drain", goOn);
        call.on("cancelled", goOn);
      });
    }
  }
  ends();
  call.end();
}

/** Waits until `holds`, two seconds at most: what one side of a call does the other sees a moment later. */
export async function until(holds: () => boolean): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- asked again only after it did not hold.
  for (const end = Date.now() + 2_000; !holds() && Date.now() < end;) await Bun.sleep(1);
}

/** Starts a server; without a script it is a 4.1.5 that answers 1 to everything. */
export async function startServer(script: Script = {}): Promise<FakeServer> {
  const received: Received[] = [];
  let cancelled = 0;
  const server = new Server({ "grpc.max_send_message_length": -1 });
  server.addService(allowlistedServices(), {
    GetCapabilities: (call: ServerUnaryCall<object, object>, callback: sendUnaryData<object>): void => {
      received.push({ call: "GetCapabilities", text: "", metadata: metadataOf(call.metadata) });
      const { version = "surrealdb-4.1.5" } = script;
      if (version instanceof Status) callback({ code: version.code, details: version.details });
      else callback(null, { capabilities: { server_version: version } });
    },
    Query: (call: ServerWritableStream<{ readonly query: string }, object>): void => {
      call.on("error", () => undefined);
      let answeredAll = false;
      // grpc-js says this of a call that ended as it should, too.
      call.on("cancelled", () => {
        if (!answeredAll) cancelled += 1;
      });
      const one: Received = { call: "Query", text: call.request.query, metadata: metadataOf(call.metadata) };
      received.push(one);
      void answer(call, (script.query ?? (() => whole(int(1))))(one), () => {
        answeredAll = true;
      });
    },
  });
  const port = await adoptServer(server, script.credentials ?? ServerCredentials.createInsecure());
  return { port, received, cancelled: () => cancelled };
}
