import { type Client, createClient } from "../../src/client";
import type { RequestBounds } from "../../src/refresh";
import { readConnectionOptions } from "../../src/connection-options";
import { fields } from "./credentials";
import { passThroughEgress } from "./egress";
import type { FakeGoogle } from "./fake-google-sheets";

export const originOf = (port: number) => ({ scheme: "http", host: "127.0.0.1", port }) as const;
const originsOf = ({ port }: Pick<FakeGoogle, "port">) => ({ token: originOf(port), api: originOf(port) });

/** The package's client on the scripted server. */
export const clientOf = (google: Pick<FakeGoogle, "port">, egress = passThroughEgress()): Client =>
  createClient({ options: readConnectionOptions(fields()), origins: originsOf(google), egress });

export const bounds = (more: Partial<RequestBounds> = {}): RequestBounds => ({
  signal: new AbortController().signal,
  deadline: Date.now() + 20_000,
  ...more,
});
