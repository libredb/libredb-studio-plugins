/**
 * The gRPC client: the one module that sends anything to ChirpStack, over the SDK's channel.
 *
 * It calls a method only through the definitions built here from the generated descriptor, which holds the methods of
 * `methods.ts` and no other, so no write and no call that answers a key can be made. Every answer and every stream
 * entry passes `withoutKeys` before it leaves, no call is retried, every call carries its deadline and its caller's
 * signal, and nothing is logged. A failure is answered as gRPC raised it; `errors.ts` words it.
 */
import { fromJSON, type MethodDefinition } from "@grpc/proto-loader";
import { type GrpcCall, openGrpcChannel } from "@libredb/provider-sdk/grpc";
import type { ConnectionOptions } from "./connection-options";
import type { StreamEntry, StreamMethod, UnaryAnswers, UnaryMethod } from "./messages";
import { CHIRPSTACK_READ_METHODS, type ChirpstackMethod } from "./methods";
import { CHIRPSTACK_DESCRIPTOR } from "./proto/descriptor";
import { withoutKeys, withVariableNames } from "./secrets";

/** The most bytes one stream delivers before it ends itself. */
const STREAM_CAP_BYTES = 8 * 1024 * 1024;

/** What bounds one call: the epoch milliseconds it must have answered by, and its caller's signal. */
export interface ReadCall {
  readonly deadline: number;
  readonly signal: AbortSignal;
}

/** An answer without its key members, and the names of those that were dropped. */
export interface Keyless<T> {
  readonly value: T;
  readonly dropped: readonly string[];
}

export interface EntryStream {
  /** The next entry; undefined after `cancel` and past the byte cap; rejects with the call's failure. */
  read(): Promise<Keyless<StreamEntry> | undefined>;
  /** Whether the stream was cut, by `cancel` or by the byte cap. */
  readonly truncated: boolean;
  cancel(): void;
}

export interface ChirpstackClient {
  call<Method extends UnaryMethod>(
    method: Method,
    request: object,
    call: ReadCall,
  ): Promise<Keyless<UnaryAnswers[Method]>>;
  stream(method: StreamMethod, request: object, call: ReadCall): EntryStream;
  close(): void;
}

type Definition = MethodDefinition<object, object>;

/** The definition of every method of the table, by `<Service>.<Method>`. */
const DEFINITIONS: ReadonlyMap<ChirpstackMethod, Definition> = (() => {
  const api = fromJSON(CHIRPSTACK_DESCRIPTOR, {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const definitions = new Map<ChirpstackMethod, Definition>();
  for (const [service, methods] of Object.entries(CHIRPSTACK_READ_METHODS)) {
    const held = api[`api.${service}`] as Readonly<Record<string, Definition>>;
    for (const method of methods)
      definitions.set(`${service}.${method}` as ChirpstackMethod, held[method] as Definition);
  }
  return definitions;
})();

function definitionOf(method: ChirpstackMethod): Definition {
  const definition = DEFINITIONS.get(method);
  if (definition === undefined) throw new TypeError(`${method} is not a method of this package`);
  return definition;
}

/** An entry with its body parsed, before the drops. A text that is no JSON is not kept: it may hold a key. */
function withParsedBody(entry: object): object {
  try {
    return { ...entry, body: JSON.parse((entry as { readonly body: string }).body) as unknown, unreadable: false };
  } catch {
    // One such entry does not hide the others: it stays without its body, and the read counts it.
    return { ...entry, body: null, unreadable: true };
  }
}

/** Opens the client's one channel; nothing is dialled until the first call. */
export function openClient(options: ConnectionOptions): ChirpstackClient {
  const channel = openGrpcChannel(options.channel);
  const metadata = { authorization: `Bearer ${options.apiKey}` };
  const grpcCall = (call: ReadCall): GrpcCall => ({
    metadata,
    deadline: new Date(call.deadline),
    signal: call.signal,
  });
  return {
    async call(method, request, call) {
      const answer = await channel.unary(definitionOf(method), request, grpcCall(call));
      return withoutKeys(method === "DeviceService.Get" ? withVariableNames(answer) : answer) as Keyless<
        UnaryAnswers[typeof method]
      >;
    },
    stream(method, request, call) {
      const stream = channel.serverStream(definitionOf(method), request, grpcCall(call), {
        maxReceivedBytes: STREAM_CAP_BYTES,
      });
      return {
        async read() {
          const entry = await stream.read();
          return entry === undefined ? undefined : (withoutKeys(withParsedBody(entry)) as Keyless<StreamEntry>);
        },
        get truncated() {
          return stream.truncated;
        },
        cancel: () => stream.cancel(),
      };
    },
    close: () => channel.close(),
  };
}
