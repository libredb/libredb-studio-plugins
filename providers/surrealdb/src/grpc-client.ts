/**
 * The package's SurrealDB client: the one module that sends, and the one that imports @grpc/proto-loader and the
 * generated descriptor, over the SDK's gRPC channel (`@libredb/provider-sdk/grpc`).
 *
 * It holds two calls. The descriptor has no other, and the service handed to the channel is filtered to their names.
 * The package's tests/unit/seam-guard.test.ts holds all of it. Every call signs in, names where it runs in its headers
 * and ends with its `Ending`; none is sent twice and nothing is logged.
 *
 * A message is taken off the wire as bytes and decoded when it is read, once its fields were counted (wire-parts.ts).
 * grpc-js reads up to sixteen messages ahead of a reader, so what waits is as large as it was on the wire and no larger.
 */
import { fromJSON, type MethodDefinition, type ServiceDefinition } from "@grpc/proto-loader";
import { type GrpcCall, openGrpcChannel } from "@libredb/provider-sdk/grpc";
import protobuf from "protobufjs";
import type { ConnectionOptions } from "./connection-options";
import type { Ending } from "./ending";
import { brokenOff, notSurrealdb, SurrealdbError } from "./errors";
import { type CountedResponse, createFrames, type Frame, type WireResponse } from "./frames";
import type { Scope } from "./names";
import { SURREALDB_DESCRIPTOR } from "./proto/descriptor";
import { callFailure, Unsent } from "./refusals";
import { countParts, MAX_MESSAGE_DEPTH, MAX_PARTS, type WireShape, wireShape } from "./wire-parts";
import type { WireValue } from "./wire-value";

/** The calls the package makes. */
export const SURREALDB_CALLS = ["GetCapabilities", "Query"] as const;
type CallName = (typeof SURREALDB_CALLS)[number];

const PACKAGE = "surrealdb.protocol.rpc.v1";
const MIB = 1_048_576;
/** The largest message the channel takes. */
const RECEIVE_CAP_BYTES = 32 * MIB;
/** The most one answer to a statement of the package's own may have. */
const MAX_WHOLE_MIB = 16;
const TOO_LARGE = `The answer is larger than ${MAX_WHOLE_MIB} MiB, the most this package reads.`;

const VERSION_WITHHELD =
  "The server does not state its version, by which the package knows what it can ask. Allow the server's version method.";

// protobufjs stops at a hundred messages inside each other, and a value takes three for each level of its own. The
// count, which runs first, refuses a deeper message by name.
protobuf.util.recursionLimit = MAX_MESSAGE_DEPTH + 1;
protobuf.Reader.recursionLimit = MAX_MESSAGE_DEPTH + 1;

let service: ServiceDefinition | undefined;

/** SurrealDB's service cut to `SURREALDB_CALLS`: the only definition a method is taken from. */
export function allowlistedServices(): ServiceDefinition {
  if (service === undefined) {
    const loaded = fromJSON(SURREALDB_DESCRIPTOR, {
      keepCase: true,
      longs: String,
      enums: String,
      defaults: false,
      oneofs: true,
    })[`${PACKAGE}.SurrealDBService`] as ServiceDefinition;
    service = Object.fromEntries(SURREALDB_CALLS.map((name) => [name, loaded[name]])) as ServiceDefinition;
  }
  return service;
}

const shapes = new Map<CallName, WireShape>();

/** A message of a call's answer, decoded once its fields were counted. */
export function decoded(name: CallName, bytes: Uint8Array): { readonly message: object; readonly parts: number } {
  let shape = shapes.get(name);
  if (shape === undefined) {
    shape = wireShape(SURREALDB_DESCRIPTOR, `${PACKAGE}.${name}Response`);
    shapes.set(name, shape);
  }
  const parts = countParts(bytes, shape);
  const { responseDeserialize } = allowlistedServices()[name] as MethodDefinition<object, object>;
  try {
    return { message: responseDeserialize(bytes as Buffer), parts };
  } catch {
    // Bytes that end inside a field, which is all the count leaves to the decoder.
    throw brokenOff();
  }
}

/** A call's method that hands on each message of its answer as it came. */
function undecoded(name: CallName): MethodDefinition<object, object> {
  return {
    ...(allowlistedServices()[name] as MethodDefinition<object, object>),
    responseDeserialize: (bytes) => ({ bytes }),
  };
}
const bytesOf = (message: object): Uint8Array => (message as { readonly bytes: Uint8Array }).bytes;

export interface QueryRequest {
  readonly text: string;
  readonly scope: Scope;
}

/** One text's answer as its frames are asked for. */
export interface Answer {
  next(): Promise<Frame>;
  /** Reads what is left without looking at it, so that the server comes to its end. */
  drain(): Promise<void>;
  /** Ends the call, unless its end was read. */
  close(): void;
}

/** What one statement of the package's own answered. */
export type Result =
  { readonly values: readonly WireValue[]; readonly single: boolean } | { readonly error: SurrealdbError };

export interface WholeAnswer {
  /** One for each statement, in their order. */
  readonly results: readonly Result[];
  readonly bytes: number;
}

/** The bounds of an answer of which a part is enough. */
export interface PartBounds {
  readonly mib: number;
  readonly timeoutMs: number;
}

/**
 * Sends statements of the package's own within the time of the call they are for. With `part`, what came within these
 * bounds is the answer.
 */
export type Send = (request: QueryRequest, part?: PartBounds) => Promise<WholeAnswer>;

export interface Client {
  /** The version the server states, which needs no sign-in. */
  version(ending: Ending): Promise<string>;
  /** Sends a text and answers it frame by frame. */
  query(request: QueryRequest, ending: Ending): Answer;
  /** Sends statements of the package's own and answers all of them. */
  whole(request: QueryRequest, ending: Ending, part?: PartBounds): Promise<WholeAnswer>;
  close(): void;
}

type Results = ({ readonly values: WireValue[]; single: boolean } | { readonly error: SurrealdbError })[];

/** Puts every frame up to the end into `results`, each statement's at its place. */
async function collect(next: () => Promise<Frame>, results: Results): Promise<void> {
  let parts = 0;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one reader takes the answer's frames in their order.
    const frame = await next();
    if (frame.kind === "end") return;
    if (frame.kind === "begin") continue;
    if (frame.kind === "failed") {
      results[frame.index] = { error: frame.error };
      continue;
    }
    parts += frame.parts;
    if (parts > MAX_PARTS) throw new SurrealdbError("byte-budget-refusal", TOO_LARGE);
    const result = (results[frame.index] ??= { values: [], single: frame.single });
    // A failed statement has no more frames, so what is here is a list.
    if ("values" in result) for (const value of frame.values) result.values.push(value);
  }
}

/** The client over one channel, which dials at its first call and lives until `close`. */
export function createClient(options: ConnectionOptions): Client {
  const { secretForms, headers, signIn } = options;
  const channel = openGrpcChannel({
    target: options.target,
    lookup: options.lookup,
    ...(options.tls === undefined ? {} : { tls: options.tls }),
    receiveCapBytes: RECEIVE_CAP_BYTES,
    retries: "none",
    unsent: () => new Unsent(),
  });
  let closed = false;

  const failureOf = (error: unknown, ending: Ending): unknown =>
    callFailure(error, { ended: ending.why, closed, token: signIn === "token", secretForms });

  const callOf = ({ namespace, database }: Scope, { signal, deadline }: Ending): GrpcCall => ({
    metadata: {
      ...headers,
      ...(namespace === undefined ? {} : { "surreal-ns": namespace }),
      ...(database === undefined ? {} : { "surreal-db": database }),
    },
    deadline,
    signal,
  });

  /** Throws where a call would be sent for nothing: its end came first, or the session's did. */
  function requireOpen(ending: Ending): void {
    if (ending.why !== undefined) throw failureOf(new Unsent(), ending);
    if (closed) throw failureOf(undefined, ending);
  }

  function query({ text, scope }: QueryRequest, ending: Ending, maxReceivedBytes: number) {
    requireOpen(ending);
    const stream = channel.serverStream(
      undecoded("Query"),
      { query: text, accepted_encodings: ["RESULT_ENCODING_VALUES"] },
      callOf(scope, ending),
      { maxReceivedBytes },
    );
    const read = async (): Promise<CountedResponse | undefined> => {
      try {
        const message = await stream.read();
        return message === undefined ? undefined : (decoded("Query", bytesOf(message)) as CountedResponse);
      } catch (error) {
        throw failureOf(error, ending);
      }
    };
    return { stream, next: createFrames(read, secretForms) };
  }

  return {
    async version(ending) {
      try {
        requireOpen(ending);
        const answer = await channel.unary(undecoded("GetCapabilities"), {}, callOf({}, ending));
        const { message } = decoded("GetCapabilities", bytesOf(answer));
        const { capabilities } = message as { readonly capabilities?: { readonly server_version?: string } };
        if (capabilities === undefined) throw notSurrealdb();
        // The server leaves it empty where its version method is denied.
        if (!capabilities.server_version) throw new SurrealdbError("connection", VERSION_WITHHELD);
        return capabilities.server_version;
      } catch (error) {
        throw failureOf(error, ending);
      } finally {
        ending.over();
      }
    },

    query(request, ending) {
      const { stream, next } = query(request, ending, Number.MAX_SAFE_INTEGER);
      return {
        next,
        async drain() {
          try {
            // oxlint-disable-next-line no-await-in-loop -- one message after the other, none of them kept.
            while ((await stream.read()) !== undefined);
          } catch (error) {
            throw failureOf(error, ending);
          }
        },
        close: () => stream.cancel(),
      };
    },

    async whole(request, ending, part) {
      try {
        const { stream, next } = query(request, ending, (part?.mib ?? MAX_WHOLE_MIB) * MIB);
        const results: Results = [];
        try {
          await collect(next, results);
        } catch (error) {
          const bounded = stream.truncated || (error instanceof SurrealdbError && error.kind === "timeout");
          if (part === undefined || !bounded) {
            throw stream.truncated ? new SurrealdbError("byte-budget-refusal", TOO_LARGE) : error;
          }
        } finally {
          stream.cancel();
        }
        // A statement a transaction left out has no result, so the list is without its place.
        return { results: Object.values(results), bytes: stream.receivedBytes };
      } finally {
        ending.over();
      }
    },

    close() {
      closed = true;
      channel.close();
    },
  };
}
