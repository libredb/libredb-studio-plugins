/**
 * What tests/integration/hostile-server.test.ts runs under Node.js, with a memory limit: the built bundle, as Studio
 * loads it, against the servers whose ports it is handed. It prints what each call came to, and the most memory it took.
 */
import { lookup } from "node:dns";
import type { ProviderModule } from "@libredb/provider-sdk/calls";

export interface HostileCase {
  readonly name: string;
  readonly port: number;
  readonly call: "execute" | "containers";
}

const call = () => ({
  deadline: Date.now() + 60_000,
  signal: AbortSignal.timeout(60_000),
  socketEgress: { lookup: () => lookup },
});

async function outcome(impl: ProviderModule["impl"], { port, call: what }: HostileCase): Promise<string> {
  const connection = { host: "127.0.0.1", port, user: "alice", password: "pass-of-alice", database: "dev" };
  const policy = { readOnly: false, sendsStatements: true, refuseWrites: false };
  let handle: unknown;
  try {
    ({ handle } = await impl.open({ ...call(), engine: "redshift", policy, connection } as never));
    if (what === "containers") {
      return JSON.stringify(await impl.objects?.tree?.(handle as never, { action: "containers" }, call() as never));
    }
    const request = { statement: "SELECT a FROM t", page: { unlimited: true } };
    const answer = await impl.console?.execute(handle as never, request as never, call() as never);
    const source = answer?.results[0];
    let rows = 0;
    let characters = 0;
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- one pull follows another.
      const batch = await source?.next({ maxRows: 5_000, maxBytes: 4 * 1_048_576, measure: () => 1 });
      rows += batch?.rows.length ?? 0;
      for (const [cell] of batch?.rows ?? []) characters += String(cell).length;
      if (batch?.done !== false) break;
    }
    await source?.close();
    return `${rows} rows, ${characters} characters`;
  } catch (error) {
    return (error as Error).message;
  } finally {
    if (handle !== undefined) await impl.close(handle as never, call() as never);
  }
}

const [bundle, handed] = process.argv.slice(2);
if (bundle !== undefined && handed !== undefined) {
  const { default: record } = (await import(bundle)) as { default: ProviderModule };
  const outcomes: Record<string, string> = {};
  for (const each of JSON.parse(handed) as HostileCase[]) {
    // oxlint-disable-next-line no-await-in-loop -- one case after another, so each has the memory to itself.
    outcomes[each.name] = await outcome(record.impl, each);
  }
  console.log(JSON.stringify({ outcomes, peakMiB: Math.round(process.resourceUsage().maxRSS / 1_024) }));
}
