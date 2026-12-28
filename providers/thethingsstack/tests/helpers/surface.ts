/** What the tree and the reads are handed: a client of a fake server, the key's rights and the bounds of a request. */
import { readAuthInfo } from "../../src/auth-info";
import { createClient } from "../../src/client";
import { readConnectionOptions } from "../../src/connection-options";
import type { Surface } from "../../src/surface";
import { API_KEY } from "./api-key";
import { capturedAnswers, capturedAuthInfo, type KeyOwner } from "./captures";
import { passThroughEgress } from "./egress";
import { type FakeServer, fakeServer, type Handler } from "./fake-server";

export interface TestSurface {
  readonly server: FakeServer;
  readonly surface: Surface;
  close(): Promise<void>;
}

/** A surface for a key of `owner` over the captured answers, with `changed` in place of some of them. */
export async function surfaceFor(
  owner: KeyOwner,
  changed: Record<string, Handler> = {},
  rights?: readonly string[],
): Promise<TestSurface> {
  const server = await fakeServer({ ...capturedAnswers(owner), ...changed });
  const connection = { host: "127.0.0.1", port: server.port, password: API_KEY };
  const client = createClient(readConnectionOptions({ connection: connection as never }), passThroughEgress());
  const key = readAuthInfo(capturedAuthInfo(owner, rights));
  if (key === undefined) throw new Error("the captured answer names no key");
  const signal = new AbortController().signal;
  return {
    server,
    surface: { client, key, bounds: () => ({ signal, timeoutMs: 5_000 }) },
    async close() {
      client.close();
      await server.close();
    },
  };
}

/** The paths a fake server was asked for, without the API's prefix, each list with its page. */
export function asked(server: FakeServer): string[] {
  return server.requests.map(({ pathname, params }) => {
    const page = params.has("page") ? `?${params.get("limit")}@${params.get("page")}` : "";
    return `${pathname.replace("/api/v3", "")}${page}`;
  });
}
