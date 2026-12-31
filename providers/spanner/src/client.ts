/**
 * The package's Spanner client: the one module that opens a channel and takes a method from the generated descriptor.
 *
 * It holds the ten calls of `rpc.ts`. A connection to Google goes to Google's own address over TLS with a token, one to
 * an emulator to the typed address in plain text and with none: `openSpannerClient` takes one of the two, so no code
 * here holds a token and a typed address together. No call is sent twice but where Google refused its token before the
 * call began, and `Commit` and `UpdateDatabaseDdl` not even then.
 */
import type { ServiceError } from "@grpc/grpc-js";
import { fromJSON, type MethodDefinition, type ServiceDefinition } from "@grpc/proto-loader";
import { grpcTarget, grpcTlsIdentity, openGrpcChannel } from "@libredb/provider-sdk/grpc";
import { isEgressRefusal, type EgressLookupSource } from "./egress";
import { asUnsent, SpannerError } from "./errors";
import type { TokenSource } from "./google-token-source";
import { type Part, readPart, type ResultBudget } from "./part-decoder";
import { SPANNER_DESCRIPTOR } from "./proto/descriptor";
import { CODE, refusalOf, type Spoken } from "./refusals";
import { type Answers, type Requests, RPCS, type RpcName, type UnaryName } from "./rpc";
import { statusDetails } from "./status-details";

const RECEIVE_CAP_BYTES = 33_554_432;
/** A server with gRPC's defaults takes a ping every five minutes from a silent call and ends one that sends many more. */
export const KEEPALIVE_MS = 120_000;
const UNARY_MS = 30_000;
/** Past the text a result may become, whatever its bytes are made of. */
const MAX_STREAM_BYTES = 536_870_912;
const GOOGLE_HOST = "spanner.googleapis.com";
const GOOGLE_PORT = 443;

/** One call's end: a moment on the system clock, and the caller's signal. */
export interface CallTime {
  readonly deadline: number;
  readonly signal: AbortSignal;
  /** Ends a call of `call` only until it is sent, its wait for a token among that; one that was sent is waited for. */
  readonly signalUntilSent?: AbortSignal;
}

/** The target of a connection to Google, replaced by the package's own tests and by nothing else. */
export interface GoogleTarget {
  readonly host: string;
  readonly port: number;
}

export type ClientAccess =
  | {
      readonly kind: "google";
      readonly tokens: TokenSource;
      readonly quotaProject?: string;
      readonly target?: GoogleTarget;
    }
  | { readonly kind: "emulator"; readonly host: string; readonly port: number };

export interface ClientOptions {
  readonly access: ClientAccess;
  readonly databaseName: string;
  readonly lookup: EgressLookupSource;
  readonly spoken: Spoken;
}

export interface PartStream {
  /** The next part; nothing at the end. */
  read(): Promise<Part | undefined>;
  /** Ends the call; later reads answer nothing. */
  cancel(): void;
}

export interface SpannerClient {
  call<Name extends UnaryName>(name: Name, request: Requests[Name], time: CallTime): Promise<Answers[Name]>;
  stream(request: Requests["ExecuteStreamingSql"], time: CallTime, budget: ResultBudget): PartStream;
  /** What a status an operation ended with says. */
  refusal(code: number, message: string): SpannerError;
  close(): void;
}

type Method = MethodDefinition<object, object>;

let methods: ReadonlyMap<RpcName, Method> | undefined;

function methodOf(name: RpcName): Method {
  if (methods === undefined) {
    const loaded = fromJSON(SPANNER_DESCRIPTOR, { keepCase: true, longs: String, enums: String, defaults: true });
    const names = Object.keys(RPCS) as RpcName[];
    methods = new Map(names.map((each) => [each, (loaded[RPCS[each].service] as ServiceDefinition)[each] as Method]));
  }
  return methods.get(name) as Method;
}

/** The calls whose work stays: whatever their answer is, the client never sends one of them a second time by itself. */
const ONCE: ReadonlySet<RpcName> = new Set(["Commit", "UpdateDatabaseDdl"]);

const endedUnsent = (): SpannerError =>
  asUnsent(new SpannerError("cancelled", "The call was ended before it was sent."));

const isStatus = (error: unknown): error is ServiceError =>
  error instanceof Error && typeof (error as Partial<ServiceError>).code === "number";

function openChannel(access: ClientAccess, lookup: EgressLookupSource) {
  const google = access.kind === "google";
  const { host, port } = google ? (access.target ?? { host: GOOGLE_HOST, port: GOOGLE_PORT }) : access;
  return openGrpcChannel({
    target: grpcTarget(host, port),
    lookup,
    // Google's name is the one checked, whatever address is dialled.
    ...(google ? { tls: grpcTlsIdentity({ mode: "verify-system", verify: true }, GOOGLE_HOST, GOOGLE_HOST) } : {}),
    receiveCapBytes: RECEIVE_CAP_BYTES,
    retries: "none",
    keepaliveTimeMs: KEEPALIVE_MS,
    unsent: endedUnsent,
  });
}

export function openSpannerClient({ access, databaseName, lookup, spoken }: ClientOptions): SpannerClient {
  const channel = openChannel(access, lookup);
  let closed = false;

  const failureOf = (error: unknown): unknown => {
    if (isEgressRefusal(error)) return asUnsent(error);
    if (error instanceof SpannerError || !isStatus(error)) return error;
    return refusalOf(error.code, error.details ?? "", statusDetails(error.metadata), spoken);
  };

  const requireOpen = (): void => {
    if (closed) throw asUnsent(new SpannerError("connection", "The connection was closed."));
  };

  /** The token of one call; its failure says that the call never left. */
  const tokenOf = async (signal: AbortSignal): Promise<string | undefined> => {
    if (access.kind === "emulator") return undefined;
    try {
      return await access.tokens.token(signal);
    } catch (error) {
      throw asUnsent(error);
    }
  };

  const metadataOf = (name: RpcName, request: object, token: string | undefined): Record<string, string> => {
    const { routedBy } = RPCS[name];
    const routed = (request as Readonly<Record<string, string>>)[routedBy] as string;
    return {
      "google-cloud-resource-prefix": databaseName,
      "x-goog-request-params": `${routedBy}=${encodeURIComponent(routed)}`,
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...(access.kind === "google" && access.quotaProject !== undefined
        ? { "x-goog-user-project": access.quotaProject }
        : {}),
    };
  };

  /** Whether the call that failed with `error` goes out once more with another token. */
  const renews = (name: RpcName, error: unknown, token: string | undefined): boolean =>
    access.kind === "google" &&
    token !== undefined &&
    isStatus(error) &&
    error.code === CODE.UNAUTHENTICATED &&
    !ONCE.has(name) &&
    access.tokens.forget(token);

  return {
    async call(name, request, { deadline, signal, signalUntilSent }) {
      const send = async (again: boolean): Promise<object> => {
        requireOpen();
        const token = await tokenOf(
          signalUntilSent === undefined ? signal : AbortSignal.any([signal, signalUntilSent]),
        );
        requireOpen();
        if (signalUntilSent?.aborted) throw endedUnsent();
        try {
          return await channel.unary(methodOf(name), request, {
            metadata: metadataOf(name, request, token),
            deadline: new Date(Math.min(deadline, Date.now() + UNARY_MS)),
            signal,
            ...(signalUntilSent === undefined ? {} : { signalUntilSent }),
          });
        } catch (error) {
          if (again && renews(name, error, token)) return send(false);
          throw failureOf(error);
        }
      };
      return (await send(true)) as Answers[typeof name];
    },

    stream(request, { deadline, signal }, budget) {
      const name = "ExecuteStreamingSql";
      const method = methodOf(name);
      const counted: Method = { ...method, responseDeserialize: (bytes) => readPart(bytes, budget) };
      let cancelled = false;
      let begun = false;
      let token: string | undefined;
      let stream: ReturnType<typeof channel.serverStream> | undefined;
      const open = async () => {
        requireOpen();
        token = await tokenOf(signal);
        if (cancelled) return undefined;
        requireOpen();
        stream = channel.serverStream(
          counted,
          request,
          { metadata: metadataOf(name, request, token), deadline: new Date(deadline), signal },
          { maxReceivedBytes: MAX_STREAM_BYTES },
        );
        return stream;
      };
      const read = async (again: boolean): Promise<Part | undefined> => {
        const from = stream ?? (await open());
        if (from === undefined) return undefined;
        let part: Part | undefined;
        try {
          part = (await from.read()) as Part | undefined;
        } catch (error) {
          if (budget.failure !== undefined) throw budget.failure;
          if (again && !begun && renews(name, error, token)) {
            stream = undefined;
            return read(false);
          }
          throw failureOf(error);
        }
        if (budget.failure !== undefined) throw budget.failure;
        if (part === undefined && from.truncated && !cancelled && !closed && !signal.aborted) {
          budget.fail("more than 512 MiB");
        }
        if (part === undefined && closed) requireOpen();
        begun = true;
        return part;
      };
      return {
        read: () => (cancelled ? Promise.resolve(undefined) : read(true)),
        cancel() {
          cancelled = true;
          stream?.cancel();
        },
      };
    },

    refusal: (code, message) => refusalOf(code, message, {}, spoken),

    close() {
      closed = true;
      channel.close();
      if (access.kind === "google") access.tokens.close();
    },
  };
}
