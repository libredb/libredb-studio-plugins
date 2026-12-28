/**
 * A gNMI target in this process: a grpc-js server on a loopback port that Docker is not needed for. Each call is
 * recorded as it arrived, metadata included, and answered by the script a test hands in.
 */
import {
  type Metadata,
  Server,
  ServerCredentials,
  type ServerDuplexStream,
  type ServerUnaryCall,
  type sendUnaryData,
} from "@grpc/grpc-js";
import { allowlistedServices } from "../../src/grpc-client";

/** One path element as the wire's loader takes it. */
export interface Elem {
  readonly name: string;
  readonly key?: Readonly<Record<string, string>>;
}

export interface TargetPath {
  readonly origin?: string;
  readonly target?: string;
  readonly elem?: readonly Elem[];
}

export interface Update {
  readonly path: TargetPath | null;
  readonly val: object | null;
}

export interface Notification {
  readonly timestamp?: string;
  readonly prefix?: TargetPath;
  readonly update: readonly Update[];
}

/** A gRPC status a target ends a call with. */
export class Status {
  constructor(
    readonly code: number,
    readonly details = "",
  ) {}
}

export interface Received {
  readonly call: "Capabilities" | "Get" | "Subscribe";
  readonly metadata: Readonly<Record<string, unknown>>;
  // The request as the server's loader decoded it, which a test reads by member.
  // oxlint-disable-next-line typescript/no-explicit-any -- a test reads the decoded request by member.
  readonly request: any;
}

export type OnceMessage = { readonly update: Notification } | { readonly sync_response: true };

export interface Script {
  readonly capabilities?: (received: Received) => object | Status;
  readonly get?: (received: Received) => readonly Notification[] | Status;
  /** The messages of one ONCE stream; a Status at the end fails it, and `hold` keeps it open without an end. */
  readonly once?: (received: Received) => Iterable<OnceMessage | Status | "hold">;
  readonly credentials?: ServerCredentials;
}

export const CAPABILITIES = {
  gNMI_version: "0.10.0",
  supported_encodings: ["JSON", "JSON_IETF"],
  supported_models: [{ name: "example", organization: "tests", version: "1" }],
};

export const SYNC: OnceMessage = { sync_response: true };
const UNIMPLEMENTED = new Status(12, "not served");

/** A ONCE that proves the credential and holds nothing else. */
const onlySync = (): OnceMessage[] => [SYNC];

export function jsonIetf(value: unknown): object {
  return { json_ietf_val: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)) };
}

/** `/a/b[k=v]` of a test as path elements, without gNMI's escapes. */
export function elems(...parts: readonly (string | readonly [string, Readonly<Record<string, string>>])[]): TargetPath {
  return { elem: parts.map((part) => (typeof part === "string" ? { name: part } : { name: part[0], key: part[1] })) };
}

export interface FakeTarget {
  readonly port: number;
  readonly received: Received[];
  /** How many Subscribes the client ended before the target did. */
  cancelled(): number;
  stop(): void;
}

const running: Server[] = [];

/** Stops every target a test started. */
export function stopTargets(): void {
  for (const server of running.splice(0)) server.forceShutdown();
}

/** Listens on a free port of this machine, until `stopTargets`. */
export async function adoptServer(server: Server, credentials: ServerCredentials): Promise<number> {
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync("127.0.0.1:0", credentials, (error, bound) => (error ? reject(error) : resolve(bound))),
  );
  running.push(server);
  return port;
}

function metadataOf(metadata: Metadata): Record<string, unknown> {
  const { username, password } = metadata.getMap();
  return { ...(username === undefined ? {} : { username }), ...(password === undefined ? {} : { password }) };
}

export async function startTarget(script: Script = {}): Promise<FakeTarget> {
  const received: Received[] = [];
  let cancelled = 0;
  const take = (call: Received["call"], metadata: Metadata, request: unknown): Received => {
    const one: Received = { call, metadata: metadataOf(metadata), request };
    received.push(one);
    return one;
  };
  const unary =
    (name: "Capabilities" | "Get", answer: (one: Received) => object | Status) =>
    (call: ServerUnaryCall<object, object>, callback: sendUnaryData<object>): void => {
      const result = answer(take(name, call.metadata, call.request));
      if (result instanceof Status) callback({ code: result.code, details: result.details });
      else callback(null, result);
    };
  const server = new Server({ "grpc.max_send_message_length": -1 });
  server.addService(allowlistedServices(), {
    Capabilities: unary("Capabilities", (one) => (script.capabilities ?? (() => CAPABILITIES))(one)),
    Get: unary("Get", (one) => {
      const answer = (script.get ?? (() => UNIMPLEMENTED))(one);
      return answer instanceof Status ? answer : { notification: answer };
    }),
    Subscribe: (call: ServerDuplexStream<object, object>): void => {
      call.on("error", () => undefined);
      call.on("cancelled", () => cancelled++);
      call.on("data", (request: object) => {
        const one = take("Subscribe", call.metadata, request);
        for (const message of (script.once ?? onlySync)(one)) {
          if (message === "hold") return;
          if (message instanceof Status) {
            call.emit("error", { code: message.code, details: message.details });
            return;
          }
          call.write(message);
        }
        call.end();
      });
    },
  });
  const port = await adoptServer(server, script.credentials ?? ServerCredentials.createInsecure());
  return { port, received, cancelled: () => cancelled, stop: () => server.forceShutdown() };
}
