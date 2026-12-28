/** The record as Studio's host reaches it: served through the SDK's `serve`, each call under a fresh context. */
import { encodedRowBytes, type ExecuteAnswer, type TreeAnswerOf, type TreeRequest } from "@libredb/provider-sdk/calls";
import { PROVIDER_ERROR_KEY } from "@libredb/provider-sdk/errors";
import { serve } from "@libredb/provider-sdk/testing";
import chirpstack from "../../src/index";
import { callContext, type Opening, openContext } from "./connection";

/** One result's columns and its rows by column. */
export interface Table {
  readonly columns: readonly string[];
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly warnings: readonly string[];
}

async function tableOf(answer: ExecuteAnswer): Promise<Table> {
  const [source] = answer.results;
  if (source === undefined) throw new Error("the answer holds no result");
  const columns = source.columns.map(({ name }) => name);
  const rows: Record<string, unknown>[] = [];
  for (;;) {
    const batch = await source.next({ maxRows: 1_000, maxBytes: 1_048_576, measure: encodedRowBytes });
    for (const row of batch.rows) rows.push(Object.fromEntries(columns.map((name, index) => [name, row[index]])));
    if (batch.done) break;
  }
  await source.close();
  return { columns, rows, warnings: answer.warnings.map(({ message }) => message) };
}

/** Opens the record under `opening`; its `close` may be called twice. */
export async function openRecord(opening: Opening) {
  const record = serve(chirpstack);
  const { handle, cautions } = await record.open(openContext(opening));
  let open = true;
  const close = async () => {
    if (!open) return;
    open = false;
    await record.close(handle, callContext());
  };
  return {
    cautions: cautions?.map(({ id }) => id) ?? [],
    health: () => record.health(handle, callContext()),
    close,
    async run(request: unknown, runId?: string): Promise<Table> {
      const statement = typeof request === "string" ? request : JSON.stringify(request);
      const page = { unlimited: true } as const;
      return tableOf(await record.console.execute(handle, { statement, page, ...(runId && { runId }) }, callContext()));
    },
    cancel: async (runId: string) => (await record.console.cancel?.(handle, { runId }, callContext()))?.cancelled,
    tree: <Request extends TreeRequest>(request: Request) =>
      record.objects?.tree?.(handle, request, callContext()) as Promise<TreeAnswerOf<Request["action"]>>,
    source: async (path: readonly string[], kind: string) =>
      record.objects?.source?.(handle, { path, kind }, callContext()),
    overview: () => record.monitoring?.panel?.(handle, { panel: "overview" } as never, callContext()),
  };
}

export type Served = Awaited<ReturnType<typeof openRecord>>;

/** The kind and the words of the refusal `promise` rejects with, as the host reads them. */
export async function refusalOf(
  promise: Promise<unknown>,
): Promise<{ readonly kind: unknown; readonly message: string }> {
  try {
    await promise;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const stated = Object.getOwnPropertyDescriptor(error, PROVIDER_ERROR_KEY)?.value as { kind?: unknown } | undefined;
    return { kind: stated?.kind, message: error.message };
  }
  throw new Error("expected a refusal");
}
