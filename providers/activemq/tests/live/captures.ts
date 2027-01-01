/**
 * Writes what a broker answered in the live check as the fixture its tests replay, `tests/fixtures/<engine>-<version>.json`:
 * each request of the table that was sent, and the reply to it. Left out is what the package does not read: the
 * request a reply repeats, the stack of a refusal, and what is long of a list or a text.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Exchange } from "./recorder";
import type { Broker } from "./stack";

/** The queues whose messages are replayed. */
const KEPT = ["kinds", "texts", "large", "held", "later", "numbered", "pair", "twin", "nothing"];
const MOST = 12;
const LONGEST = 1_000;

/** The queue a request names, in its MBean or in the field it looks for. */
function nameOf({ read: { mbean, body } }: Exchange): string | undefined {
  const [first] = (body.arguments ?? []) as readonly unknown[];
  const field =
    typeof first === "string" && first.startsWith("{") ? (JSON.parse(first) as { value: string }) : undefined;
  return field?.value ?? (mbean.parts.get("queue") ?? mbean.parts.get("destinationName"))?.value;
}

/** The first messages of a list, which holds up to a thousand of one kind, and the beginning of a very long text. */
function shortened(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.slice(0, MOST).map((message: Readonly<Record<string, unknown>>) => {
    const { Text: text } = message;
    return typeof text === "string" && text.length > LONGEST ? { ...message, Text: text.slice(0, LONGEST) } : message;
  });
}

export function capture({ engine, version }: Broker, exchanges: readonly Exchange[]): void {
  const kept = new Map<string, object>();
  for (const exchange of exchanges) {
    const { read, reply } = exchange;
    const name = nameOf(exchange);
    if (reply === undefined || (name !== undefined && name !== "*" && !KEPT.some((each) => name.startsWith(each))))
      continue;
    const { request: _request, stacktrace: _stacktrace, ...rest } = reply;
    const key = JSON.stringify(read.body);
    // The broker refuses the opening with another origin, and answers it with its own.
    if (!kept.has(key) || reply.status === 200)
      kept.set(key, {
        request: read.body,
        reply: { ...rest, ...("value" in rest ? { value: shortened(rest.value) } : {}) },
      });
  }
  const file = join(import.meta.dir, "..", "fixtures", `${engine}-${version}.json`);
  writeFileSync(file, `[\n${[...kept.values()].map((each) => JSON.stringify(each)).join(",\n")}\n]\n`);
}
