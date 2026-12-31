/**
 * What each release answered to the requests of the package, and the calls those requests come from: the live check
 * makes the calls against a real server and writes the answers down (tests/live/captures.ts), and a test makes them
 * again against the answers.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { callContext, readAll, type served } from "./served";
import type { Sent } from "./zookeeper-server";

export const CAPTURED_VERSIONS = ["3.8.8", "3.9.7", "3.10.0"] as const;

/** Requests by their type and record, each with the code and the record of its answer; the bytes are hex. */
export interface Captured {
  /** The answer to `srvr`. */
  readonly state: string;
  readonly answers: Readonly<Record<string, { readonly code: number; readonly record: string }>>;
}

export const FIXTURES = path.join(import.meta.dir, "..", "fixtures");
export const keyOf = ({ name, bytes }: Sent): string => `${name} ${bytes.toString("hex")}`;

export function captured(version: string): Captured {
  return JSON.parse(readFileSync(path.join(FIXTURES, `zookeeper-${version}`, "answers.json"), "utf8")) as Captured;
}

const STATEMENTS = [
  "whoami",
  "ls /app",
  "ls --data /app",
  "ls --data /names",
  "ls --data /mixed",
  "get /",
  "get /app",
  "get /app/config",
  "stat /app/config",
  "getAcl /listed",
  "getAllChildrenNumber /app",
  // Each of these is refused by the server and changes nothing.
  "get /none",
  "get /mixed/closed",
  "getAcl /mixed/closed",
  "create /app/config x",
  "create /none/a x",
  "create /app/live/a x",
  "create /mixed/closed/a x",
  "create /app/a x auth::cdrwa",
  "set /mixed/closed x",
  "set -v 7 /app/config x",
  "setAcl /mixed/closed world:anyone:r",
  "setAcl -v 7 /app/config world:anyone:r",
  "delete /app",
  "delete /zookeeper",
  "delete -v 7 /app/config",
  "delete /mixed/closed/a",
] as const;

type Served = ReturnType<typeof served>;

/** Every call Studio makes of the package, and what each came to, by its name. */
export async function everyCall(
  provider: Served,
  handle: Awaited<ReturnType<Served["open"]>>["handle"],
): Promise<Record<string, unknown>> {
  const told: Record<string, unknown> = {};
  const call = async (name: string, work: () => Promise<unknown> | undefined) => {
    told[name] = await (work() ?? Promise.reject(new Error(`${name} is not served`))).catch(
      ({ message }: Error) => message,
    );
  };
  const context = callContext();
  for (const pattern of ["/", "/app/", "/mixed/"]) {
    const request = { level: true, pattern, cursor: "0", count: 200 } as const;
    // oxlint-disable-next-line no-await-in-loop -- one call after another, as they are written down.
    await call(`keys ${pattern}`, () => provider.objects?.keyScan?.(handle, request, context));
  }
  for (const node of ["/app/config", "/app/bytes", "/app", "/mixed/closed", "/listed"]) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await call(`source ${node}`, () => provider.objects?.source?.(handle, { path: [node], kind: "node" }, context));
  }
  await call("overview", () => provider.monitoring?.panel?.(handle, { panel: "overview" }, context));
  await call("health", () => provider.health?.(handle, context));
  await call("check", () => provider.testConnection?.check?.(handle, context));
  for (const statement of STATEMENTS) {
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await call(statement, async () => {
      const page = { limit: 500, offset: 0 };
      const answer = await provider.console?.execute?.(handle, { statement, page }, context);
      if (answer === undefined) throw new Error("execute is not served");
      return readAll(answer, 500);
    });
  }
  return told;
}
