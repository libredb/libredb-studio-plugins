/**
 * An in-process gRPC server over ChirpStack's whole vendored API, so it can answer every field a real server could,
 * those the package's pruned descriptor leaves out included, and records every call it receives.
 *
 * A method answers what `answers` holds for `<Service>.<Method>`: a message, or a function of the request that answers
 * one, throws `status(...)` or never answers (`NEVER`). A streaming method's answer is the list of its entries; the
 * stream then stays open until the client ends it, as ChirpStack's does. A method with no answer is UNIMPLEMENTED.
 */
import {
  Server,
  ServerCredentials,
  type ServerUnaryCall,
  type sendUnaryData,
  type ServerWritableStream,
  type ServiceDefinition,
} from "@grpc/grpc-js";
import { API, apiMethod } from "./api";

/** A request as a server reads it, every field its message has present, so two spellings of one request are equal. */
export function readRequest(method: string, request: object): Record<string, unknown> {
  const shape = apiMethod(method);
  return shape.requestDeserialize(shape.requestSerialize(request)) as Record<string, unknown>;
}

/** An answer that never comes. */
export const NEVER = Symbol("never");

/** The gRPC status a handler throws. */
export function status(code: number, details = ""): Error {
  return Object.assign(new Error(details), { code, details });
}

export interface Received {
  readonly method: string;
  readonly request: Readonly<Record<string, unknown>>;
  readonly authorization: unknown;
}

type Handler = (request: Record<string, unknown>, authorization: unknown) => unknown;
export type Answers = Readonly<Record<string, unknown>>;

export interface FakeServer {
  readonly port: number;
  /** Every call received, in order. */
  readonly received: Received[];
  /** Streams still open on the server. */
  openStreams(): number;
  /** Replaces the answers named and keeps the others. */
  answer(answers: Answers): void;
  stop(): void;
}

export async function startFakeServer(
  answers: Answers,
  credentials: ServerCredentials = ServerCredentials.createInsecure(),
): Promise<FakeServer> {
  let current: Answers = { ...answers };
  const received: Received[] = [];
  const open = new Set<object>();
  const server = new Server();

  const answerTo = (name: string, call: { request: object; metadata: { get(key: string): unknown[] } }): unknown => {
    const request = call.request as Record<string, unknown>;
    const [authorization] = call.metadata.get("authorization");
    received.push({ method: name, request, authorization });
    const answer = current[name];
    if (answer === undefined) throw status(12, `The server does not implement the method ${name}`);
    return typeof answer === "function" ? (answer as Handler)(request, authorization) : answer;
  };

  for (const [service, definition] of API) {
    const handlers: Record<string, unknown> = {};
    for (const [method, shape] of Object.entries(definition)) {
      const name = `${service}.${method}`;
      handlers[method] = shape.responseStream
        ? (call: ServerWritableStream<object, object>) => {
            open.add(call);
            call.on("cancelled", () => open.delete(call));
            try {
              const entries = answerTo(name, call);
              if (entries !== NEVER) for (const entry of entries as object[]) call.write(entry);
            } catch (error) {
              open.delete(call);
              call.emit("error", error);
            }
          }
        : (call: ServerUnaryCall<object, object>, callback: sendUnaryData<object>) => {
            try {
              const answer = answerTo(name, call);
              if (answer !== NEVER) callback(null, answer as object);
            } catch (error) {
              callback(error as Error);
            }
          };
    }
    server.addService(definition as unknown as ServiceDefinition, handlers as never);
  }
  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync("127.0.0.1:0", credentials, (error, bound) => (error ? reject(error) : resolve(bound)));
  });
  return {
    port,
    received,
    openStreams: () => open.size,
    answer: (more) => {
      current = { ...current, ...more };
    },
    stop: () => server.forceShutdown(),
  };
}
