/** A client of the package's own against the scripted server, and what a call of it is refused with. */
import { type Client, createClient, type RequestBounds } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import { SalesforceError } from "../../src/errors";
import { FIELDS } from "./credentials";
import { passThroughEgress } from "./egress";

/** `fields` stand in the place of what the other tests sign in with. */
export function clientAt(port: number, fields: Partial<Record<keyof typeof FIELDS, string>> = {}): Client {
  const options = readConnectionOptions({ ...FIELDS, ...fields });
  return createClient({
    options: { ...options, origin: { scheme: "http", host: "127.0.0.1", port }, tls: null },
    egress: passThroughEgress(),
  });
}

export const bounds = (over: Partial<RequestBounds> = {}): RequestBounds => ({
  signal: new AbortController().signal,
  deadline: Date.now() + 20_000,
  ...over,
});

/** The package's own failure of `work`; anything else it does fails the test. */
export async function failureOf(work: Promise<unknown>): Promise<SalesforceError> {
  const error = await work.then(
    () => new Error("expected a failure"),
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof SalesforceError)) throw error;
  return error;
}
