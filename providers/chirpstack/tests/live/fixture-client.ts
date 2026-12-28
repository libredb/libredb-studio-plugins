/**
 * A gRPC client over ChirpStack's whole API, for what the package cannot do and must not: writing the live check's
 * objects, reading the keys whose absence the check asserts, and capturing the answers the tests replay.
 */
import { Client, credentials, Metadata } from "@grpc/grpc-js";
import { apiMethod } from "../helpers/api";

/** What a call answered: its message, or the status that refused it. */
export type Outcome =
  { readonly answer: Record<string, unknown> } | { readonly code: number; readonly details: string };

const CALL_MS = 10_000;

export function fixtureClient(port: number) {
  const client = new Client(`127.0.0.1:${port}`, credentials.createInsecure());
  const metadataOf = (key: string | undefined) => {
    const metadata = new Metadata();
    if (key !== undefined) metadata.set("authorization", `Bearer ${key}`);
    return metadata;
  };
  const outcome = (method: string, request: object, key?: string) =>
    new Promise<Outcome>((resolve) => {
      const { path, requestSerialize, responseDeserialize } = apiMethod(method);
      const options = { deadline: Date.now() + CALL_MS };
      client.makeUnaryRequest(
        path,
        requestSerialize,
        responseDeserialize,
        request,
        metadataOf(key),
        options,
        (error, answer) =>
          resolve(
            error
              ? { code: error.code, details: error.details }
              : { answer: answer as unknown as Record<string, unknown> },
          ),
      );
    });
  return {
    outcome,
    async call(method: string, request: object, key?: string): Promise<Record<string, unknown>> {
      const found = await outcome(method, request, key);
      if ("answer" in found) return found.answer;
      throw new Error(`${method} was refused with code ${found.code}: ${found.details}`);
    },
    /** The entries a stream sends in `windowMs`, bodies as sent. */
    entries: (method: string, request: object, key: string, windowMs: number) =>
      new Promise<object[]>((resolve, reject) => {
        const { path, requestSerialize, responseDeserialize } = apiMethod(method);
        const received: object[] = [];
        const options = { deadline: Date.now() + windowMs };
        client
          .makeServerStreamRequest(path, requestSerialize, responseDeserialize, request, metadataOf(key), options)
          .on("data", (entry: object) => received.push(entry))
          .on("end", () => {})
          .on("error", (error: Error & { readonly code?: number }) =>
            error.code === 4 ? resolve(received) : reject(error),
          );
      }),
    close: () => client.close(),
  };
}

export type FixtureClient = ReturnType<typeof fixtureClient>;
