/** The package's built bundle as Studio's host uses it, for the checks of both kinds of server. */
import { lookup } from "node:dns";
import { connect, createServer, type Socket } from "node:net";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;
type Row = Record<string, Loose>;

export const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => from + at);
export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function equal(actual: unknown, expected: unknown): void {
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left !== right) throw new Error(`expected ${right?.slice(0, 900)}, got ${left?.slice(0, 900)}`);
}

export interface RunOptions {
  readonly page?: object;
  readonly runId?: string;
  readonly signal?: AbortSignal;
}

export async function loadPackage(bundle: string) {
  const { default: record } = (await import(pathToFileURL(bundle).href)) as { default: Loose };
  const { impl } = record;
  /** Everything the package answered or refused, to look for secrets in. */
  const seen: string[] = [];
  const context = (signal: AbortSignal = AbortSignal.timeout(120_000)) => ({
    deadline: Date.now() + 120_000,
    signal,
    env: { get: () => undefined },
    socketEgress: { lookup: () => lookup },
  });
  const noted = <T>(answer: T): T => {
    seen.push(JSON.stringify(answer)?.slice(0, 200_000) ?? "");
    return answer;
  };

  async function open(port: number, connection: object = {}, rest: object = {}) {
    const { handle } = await impl.open({
      ...context(),
      engine: "pulsar",
      connectionId: "live",
      connection: { host: "127.0.0.1", port, ...connection },
      egress: { blocksPrivateHosts: false, source: "default" },
      trust: { certificates: [] },
      policy: {
        ...{ readOnly: false, sendsStatements: true, allowExternalFileAccess: false },
        ...{ refuseWrites: false, managed: false, literalSeedFile: false },
      },
      ...rest,
    });
    return {
      /** The rows of a request, and what was said of them. */
      async run(request: object, { page = { unlimited: true }, runId, signal }: RunOptions = {}) {
        const asked = { statement: JSON.stringify(request), page, ...(runId === undefined ? {} : { runId }) };
        const answer = await impl.console.execute(handle, asked, context(signal));
        const [result] = answer.results;
        const names = result.columns.map(({ name }: Loose) => name);
        const rows: Row[] = [];
        let end: Loose;
        try {
          for (let done = false; !done;) {
            // oxlint-disable-next-line no-await-in-loop -- each pull goes on from the one before it.
            const batch = await result.next({ maxRows: 1_000, maxBytes: 4_194_304, measure: () => 1_000 });
            for (const row of batch.rows)
              rows.push(Object.fromEntries(names.map((name: string, at: number) => [name, row[at]])));
            ({ done } = batch);
          }
        } finally {
          end = await result.close();
        }
        const said = [...answer.warnings, ...(end?.warnings ?? [])].map(({ message }: Loose) => message);
        return noted({ rows, said, rowCount: end?.rowCount as number | undefined });
      },
      cancel: (runId: string) => impl.console.cancel(handle, { runId }, context()),
      tree: async (request: object) => noted(await impl.objects.tree(handle, request, context())),
      source: async (topic: string, kind = "topic") =>
        noted(await impl.objects.source(handle, { path: topic.split("/"), kind }, context())),
      overview: async () => noted((await impl.monitoring.panel(handle, { panel: "overview" }, context())).overview),
      health: async () => noted(await impl.health(handle, context())),
      cautions: async (): Promise<string[]> =>
        noted(await impl.testConnection.check(handle, context())).cautions.map(({ id }: Loose) => id),
      close: () => impl.close(handle, context()),
    };
  }

  return {
    open,
    seen,
    /** What a call was refused with, or `answered`. */
    refusal: (work: Promise<unknown>): Promise<string> =>
      work.then(
        () => "answered",
        ({ message }: Error) => noted(message),
      ),
  };
}

export type Opened = Awaited<ReturnType<Awaited<ReturnType<typeof loadPackage>>["open"]>>;

/** Runs named checks one after another, and prints a line for each. */
export function checker(title: string) {
  const unhandled: unknown[] = [];
  process.on("unhandledRejection", (error) => unhandled.push(error));
  const runtime =
    process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
  console.log(`${title} under ${runtime}`);
  let [passed, failed] = [0, 0];
  return {
    unhandled,
    async check(name: string, work: () => Promise<unknown>): Promise<void> {
      const started = performance.now();
      try {
        const told = await work();
        passed += 1;
        const more = typeof told === "string" ? `, ${told}` : "";
        console.log(`ok      ${name} (${Math.round(performance.now() - started)} ms${more})`);
      } catch (error) {
        failed += 1;
        console.log(`FAILED  ${name}: ${(error as Error).message}`);
      }
    },
    end(): void {
      console.log(`${passed} passed, ${failed} failed`);
      process.exitCode = failed === 0 ? 0 : 1;
    },
  };
}

/** A relay to `port` of this machine that holds every byte for `ms` each way, and counts the requests it is sent. */
export async function relay(port: number, ms: number) {
  let requests = 0;
  const server = createServer((from) => {
    const to = connect({ host: "127.0.0.1", port, noDelay: true });
    const pairs: readonly (readonly [Socket, Socket])[] = [
      [from, to],
      [to, from],
    ];
    for (const [one, other] of pairs) {
      one.on("data", (bytes: Buffer) => {
        if (one === from) requests += bytes.toString("latin1").match(/^(?:GET|HEAD) \//gm)?.length ?? 0;
        setTimeout(() => other.write(bytes), ms);
      });
      one.on("close", () => setTimeout(() => other.destroy(), ms));
      one.on("error", () => undefined);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as { port: number }).port,
    requests: () => requests,
    close: () => server.close(),
  };
}
