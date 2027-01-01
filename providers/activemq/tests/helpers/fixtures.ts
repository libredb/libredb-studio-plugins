/** What the tested brokers answered in the live check, which wrote these files (tests/live/captures.ts). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseExact } from "@libredb/provider-sdk/values";
import type { Reply } from "./fake-bridge";

export const VERSIONS = { artemis: ["2.44.0", "2.58.0"], activemq: ["5.19.13", "6.4.1"] } as const;
/** Each broker the package was tried with. */
export const BROKERS = [
  ...VERSIONS.artemis.map((version) => ({ engine: "artemis" as const, version })),
  ...VERSIONS.activemq.map((version) => ({ engine: "activemq" as const, version })),
];

/** The replies of a broker by the request they answer, as the package writes it. */
export function capturedReplies({ engine, version }: (typeof BROKERS)[number]): ReadonlyMap<string, Reply> {
  const file = join(import.meta.dir, "..", "fixtures", `${engine}-${version}.json`);
  const exchanges = parseExact(readFileSync(file, "utf8")) as { readonly request: unknown; readonly reply: Reply }[];
  return new Map(exchanges.map(({ request, reply }) => [JSON.stringify(request), reply]));
}
