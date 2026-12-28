/**
 * The package's gNMI client: the one module that imports @grpc/proto-loader and the generated descriptor, over the
 * SDK's gRPC channel (`@libredb/provider-sdk/grpc`).
 *
 * It holds three calls and cannot write. The descriptor has no Set, the service handed to the channel is filtered to
 * the three names below, and every Subscribe is built in one place here, with mode ONCE. The one extension it can send
 * is Depth. The package's tests/unit/seam-guard.test.ts holds all of it.
 *
 * Every call carries the user name and password as metadata, a deadline and the caller's signal; no call is retried
 * and nothing is logged. An answer is read into the package's own form here, and the values of nodes that hold key
 * material are dropped here (`withheld.ts`), so no module above can put one into a row, a source text or an error.
 */
import { fromJSON, type MethodDefinition, type ServiceDefinition } from "@grpc/proto-loader";
import { type GrpcCall, type GrpcServerStream, openGrpcChannel } from "@libredb/provider-sdk/grpc";
import { Budget, TooManyParts } from "./budget";
import type { GnmiConnectionOptions } from "./connection-options";
import { type CUTS, MAX_UPDATES, MAX_VERSION, PART_CHARACTERS, RECEIVE_CAP_BYTES } from "./constants";
import { CallFailure, type GnmiRpc, toCallFailure } from "./error-table";
import type { Path, PathElement } from "./paths";
import { GNMI_DESCRIPTOR } from "./proto/descriptor";
import { type JsonValue, MalformedAnswer, type NodeValue, readValue, type WireValue } from "./values";
import { serverText } from "./server-text";
import { countParts, type WireShape, wireShape } from "./wire-parts";
import {
  countWithheld,
  isWithheldName,
  isWithheldNode,
  nothingWithheld,
  statedKeys,
  type Withheld,
  withholdIn,
} from "./withheld";

/** The calls the package makes, all of them reads. */
export const GNMI_CALLS = ["Capabilities", "Get", "Subscribe"] as const satisfies readonly GnmiRpc[];

const PACKAGE = "gnmi";
const SERVICE = `${PACKAGE}.gNMI`;
/** gNMI's encodings, in the order of their numbers. */
const ENCODING_NAMES = ["JSON", "BYTES", "PROTO", "ASCII", "JSON_IETF"] as const;

export type GnmiEncoding = "JSON_IETF" | "JSON" | "PROTO";
export type GetType = "ALL" | "CONFIG" | "STATE" | "OPERATIONAL";

/** One call's end: a moment on the system clock, and the caller's signal. */
export interface CallTime {
  readonly deadline: number;
  readonly signal: AbortSignal;
}

/** One node a target answered, its path whole. */
export interface GnmiUpdate {
  readonly path: Path;
  /** Absent when the node's name says it holds key material. */
  readonly value?: NodeValue;
  /** The members of the value itself that were withheld: their names, which are no secret. */
  readonly withheldMembers?: readonly string[];
  /** Set where the node below `path` is a list entry whose key is key material, so it cannot be named. */
  readonly unnamed?: true;
  /** Nanoseconds since 1970, as the target wrote them. */
  readonly timestamp: string;
}

export interface GnmiAnswer {
  readonly updates: readonly GnmiUpdate[];
  readonly withheld: Withheld;
  /** Which bound cut the answer short; absent for a whole one. */
  readonly cut?: keyof typeof CUTS;
  /** Whether a ONCE stream said that it was complete; true for a Get. */
  readonly synced: boolean;
}

export interface GnmiCapabilities {
  readonly version: string;
  readonly encodings: readonly string[];
  readonly models: number;
}

export interface GetRead {
  readonly paths: readonly Path[];
  readonly origin: string;
  readonly encoding: GnmiEncoding;
  readonly type: GetType;
  readonly depth?: number;
}

export type OnceRead = Pick<GetRead, "paths" | "origin" | "encoding">;

export interface GnmiClient {
  capabilities(time: CallTime): Promise<GnmiCapabilities>;
  get(read: GetRead, time: CallTime): Promise<GnmiAnswer>;
  once(read: OnceRead, time: CallTime): Promise<GnmiAnswer>;
  /** Subscribe ONCE on the root asking for no values: resolves at the first message or the clean end. */
  check(credential: "with-credential" | "without-credential", encoding: GnmiEncoding, time: CallTime): Promise<void>;
  close(): void;
}

let service: ServiceDefinition | undefined;

/** gNMI's service cut to `GNMI_CALLS`: the only definition a method is taken from. */
export function allowlistedServices(): ServiceDefinition {
  if (service === undefined) {
    const loaded = fromJSON(GNMI_DESCRIPTOR, {
      keepCase: true,
      longs: String,
      enums: String,
      defaults: true,
      oneofs: true,
    })[SERVICE] as ServiceDefinition;
    service = Object.fromEntries(GNMI_CALLS.map((name) => [name, loaded[name]])) as ServiceDefinition;
  }
  return service;
}

const shapes = new Map<GnmiRpc, WireShape>();

function answerShape(name: GnmiRpc): WireShape {
  let shape = shapes.get(name);
  if (shape === undefined) {
    shape = wireShape(GNMI_DESCRIPTOR, PACKAGE, name === "Capabilities" ? "CapabilityResponse" : `${name}Response`);
    shapes.set(name, shape);
  }
  return shape;
}

/** One call's method, whose answers spend from the call's budget before they are decoded. */
function method(name: GnmiRpc, budget: Budget): MethodDefinition<object, object> {
  const definition = allowlistedServices()[name] as MethodDefinition<object, object>;
  return {
    ...definition,
    responseDeserialize: (bytes) => {
      countParts(bytes, answerShape(name), budget);
      return definition.responseDeserialize(bytes);
    },
  };
}

/** What stands in a ONCE stream for the message that passed the budget. */
const PAST_BUDGET: object = Object.freeze({});

/**
 * Subscribe for a read whose messages before the bound are kept. A throw from here would fail the stream, and with it
 * the messages that arrived whole and still wait for their reader, so the message past the bound is marked instead.
 */
function cutMethod(budget: Budget): MethodDefinition<object, object> {
  const definition = allowlistedServices()["Subscribe"] as MethodDefinition<object, object>;
  let past = false;
  return {
    ...definition,
    responseDeserialize: (bytes) => {
      past ||= !budget.fits(() => countParts(bytes, answerShape("Subscribe"), budget));
      return past ? PAST_BUDGET : definition.responseDeserialize(bytes);
    },
  };
}

// -- the wire's shapes, as the loader options above decode them ------------------------------------------------------

interface WirePath {
  readonly element: readonly string[];
  readonly elem: readonly { readonly name: string; readonly key: Readonly<Record<string, string>> }[];
}

interface WireNotification {
  readonly timestamp: string;
  readonly prefix: WirePath | null;
  readonly update: readonly { readonly path: WirePath | null; readonly val: WireValue | null }[];
}

interface WireSubscribeResponse {
  readonly response?: string;
  readonly update?: WireNotification;
}

function wirePath(path: Path, origin: string): object {
  return { origin, elem: path.map(({ name, key }) => ({ name, key: { ...key } })) };
}

function pathOf(wire: WirePath | null): PathElement[] {
  if (wire === null) return [];
  if (wire.elem.length === 0 && wire.element.length > 0) {
    throw new MalformedAnswer("it names nodes in the path form gNMI replaced in version 0.4.0");
  }
  return wire.elem.map(({ name, key }) => ({
    name,
    key: Object.assign(Object.create(null) as Record<string, string>, key),
  }));
}

/** What joining `prefix` to one update costs. */
function joinCost(prefix: Path): number {
  let parts = prefix.length;
  let characters = 0;
  for (const { name, key } of prefix) {
    characters += name.length;
    for (const [keyName, value] of Object.entries(key)) {
      parts++;
      characters += keyName.length + value.length;
    }
  }
  return parts + Math.floor(characters / PART_CHARACTERS);
}

/** What an answer in gNMI's first error form is refused with: later versions fail the call with a gRPC status. */
const OLD_ERROR = "it carries an error message in the form gNMI replaced with the gRPC status";

/** Collects updates into an answer, dropping what is withheld and stopping at the bound. */
class Collector {
  readonly updates: GnmiUpdate[] = [];
  readonly withheld = nothingWithheld();
  full = false;
  /** The entries that were left out by their keys, so each is told once. */
  private readonly unnamed = new Set<string>();

  constructor(private readonly budget: Budget) {}

  add(notification: WireNotification): void {
    const prefix = pathOf(notification.prefix);
    const cost = joinCost(prefix);
    const { timestamp } = notification;
    for (const update of notification.update) {
      if (this.updates.length === MAX_UPDATES) {
        this.full = true;
        return;
      }
      this.budget.spend(cost);
      const path = [...prefix, ...pathOf(update.path)];
      const keyed = path.findIndex(({ key }) => Object.keys(key).some(isWithheldName));
      if (keyed !== -1) {
        // The entry's key is the key material, so only what stands above it can be named.
        countWithheld(this.withheld, undefined);
        const entry = JSON.stringify(path.slice(0, keyed + 1));
        if (!this.unnamed.has(entry)) this.updates.push({ path: path.slice(0, keyed), timestamp, unnamed: true });
        this.unnamed.add(entry);
        continue;
      }
      const stated = statedKeys(path);
      const value = readValue(update.val, this.budget);
      const json: JsonValue | undefined = value.json;
      // A value the package cannot look into may hold a secret under a name nobody checked.
      if (
        json === undefined ||
        path.some(({ name }) => isWithheldName(name)) ||
        isWithheldNode(path.at(-1)?.name ?? "", json, stated)
      ) {
        countWithheld(this.withheld, json);
        this.updates.push({ path, timestamp });
      } else {
        const withheldMembers = withholdIn(json, this.withheld, stated);
        this.updates.push({ path, timestamp, value, ...(withheldMembers.length === 0 ? {} : { withheldMembers }) });
      }
    }
  }
}

/** The client over one channel, which dials at its first call and lives until `close`. */
export function createGnmiClient(options: GnmiConnectionOptions): GnmiClient {
  const channel = openGrpcChannel({
    target: options.target,
    lookup: options.lookup,
    ...(options.tls === undefined ? {} : { tls: options.tls }),
    receiveCapBytes: RECEIVE_CAP_BYTES,
    retries: "none",
    // A call its own signal ended reads the same whether or not it left: `toCallFailure` looks at the signal.
    unsent: (status) => status,
  });
  let closed = false;

  const grpcCall = (time: CallTime, metadata = options.metadata): GrpcCall => ({
    metadata,
    deadline: new Date(time.deadline),
    signal: time.signal,
  });

  /** `run`, its failure classified. */
  const calling = async <T>(rpc: GnmiRpc, time: CallTime, run: () => Promise<T>): Promise<T> => {
    try {
      if (closed) throw new CallFailure("closed", rpc);
      time.signal.throwIfAborted();
      return await run();
    } catch (error) {
      if (closed) throw new CallFailure("closed", rpc);
      throw toCallFailure(error, rpc, { ...time, now: Date.now() }, options.secretForms);
    }
  };

  const prefix = options.prefixTarget === "" ? {} : { prefix: { target: options.prefixTarget } };

  const subscribe = (
    read: OnceRead,
    updatesOnly: boolean,
    call: GrpcCall,
    definition: MethodDefinition<object, object>,
  ): GrpcServerStream =>
    channel.serverStream(
      definition,
      {
        subscribe: {
          ...prefix,
          subscription: read.paths.map((path) => ({ path: wirePath(path, read.origin) })),
          mode: "ONCE",
          encoding: read.encoding,
          updates_only: updatesOnly,
        },
      },
      call,
      { maxReceivedBytes: RECEIVE_CAP_BYTES },
    );

  return {
    capabilities: (time) =>
      calling("Capabilities", time, async () => {
        const answer = (await channel.unary(method("Capabilities", new Budget()), {}, grpcCall(time))) as {
          readonly gNMI_version: string;
          readonly supported_encodings: readonly unknown[];
          readonly supported_models: readonly unknown[];
        };
        const offered = new Set(answer.supported_encodings);
        const version = serverText(answer.gNMI_version, options.secretForms);
        return {
          version: version.length > MAX_VERSION ? `${version.slice(0, MAX_VERSION)}...` : version,
          encodings: ENCODING_NAMES.filter((name) => offered.has(name)),
          models: answer.supported_models.length,
        };
      }),

    get: (read, time) =>
      calling("Get", time, async () => {
        const request = {
          ...prefix,
          path: read.paths.map((path) => wirePath(path, read.origin)),
          type: read.type,
          encoding: read.encoding,
          ...(read.depth === undefined ? {} : { extension: [{ depth: { level: read.depth } }] }),
        };
        const budget = new Budget();
        const answer = (await channel.unary(method("Get", budget), request, grpcCall(time))) as {
          readonly notification: readonly WireNotification[];
          readonly error: object | null;
        };
        if (answer.error !== null) throw new MalformedAnswer(OLD_ERROR);
        const collector = new Collector(budget);
        for (const notification of answer.notification) collector.add(notification);
        return {
          updates: collector.updates,
          withheld: collector.withheld,
          synced: true,
          ...(collector.full ? { cut: "updates" as const } : {}),
        };
      }),

    once: (read, time) =>
      calling("Subscribe", time, async () => {
        const budget = new Budget();
        const stream = subscribe(read, false, grpcCall(time), cutMethod(budget));
        const collector = new Collector(budget);
        let synced = false;
        let past = false;
        try {
          while (!synced && !collector.full && !past) {
            // oxlint-disable-next-line no-await-in-loop -- one reader takes the stream's messages in order.
            const message = (await stream.read()) as WireSubscribeResponse | undefined;
            if (message === undefined) break;
            if (message.response === "error") throw new MalformedAnswer(OLD_ERROR);
            const { update } = message;
            if (message.response === "sync_response") synced = true;
            else if (message === PAST_BUDGET) past = true;
            else if (update) past = !budget.fits(() => collector.add(update));
          }
          // An answer cut before anything of it was kept would read as an empty one.
          if (past && collector.updates.length === 0) throw new TooManyParts();
          const cut = past ? "parts" : collector.full ? "updates" : stream.truncated ? "bytes" : undefined;
          return {
            updates: collector.updates,
            withheld: collector.withheld,
            synced,
            ...(cut === undefined ? {} : { cut }),
          };
        } finally {
          stream.cancel();
        }
      }),

    check: (credential, encoding, time) =>
      calling("Subscribe", time, async () => {
        const call = grpcCall(time, credential === "with-credential" ? options.metadata : {});
        const root = { paths: [[]], origin: options.pathOrigin, encoding };
        const stream = subscribe(root, true, call, method("Subscribe", new Budget()));
        try {
          const message = (await stream.read()) as WireSubscribeResponse | undefined;
          if (message?.response === "error") throw new MalformedAnswer(OLD_ERROR);
        } finally {
          stream.cancel();
        }
      }).catch((error: unknown) => {
        // A target that ignores updates_only and sends more than is read has accepted the credential all the same.
        if (!(error instanceof CallFailure && error.category === "receive-cap")) throw error;
      }),

    close: () => {
      closed = true;
      channel.close();
    },
  };
}
