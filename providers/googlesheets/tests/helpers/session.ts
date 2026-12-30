/** The record opened on a scripted spreadsheet, and its calls written short. */
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import { type FakeGoogle, fakeGoogle, type FakeSpreadsheet } from "./fake-google-sheets";
import { callContext, type CallOptions, openContext, type Opening, served, type Whole, wholeOf } from "./served";

export interface RunOptions extends CallOptions {
  readonly page?: PageBound;
  readonly runId?: string;
}

export interface Session {
  readonly google: FakeGoogle;
  readonly record: ReturnType<typeof served>;
  readonly handle: Awaited<ReturnType<ReturnType<typeof served>["open"]>>["handle"];
  execute(request: object | string, options?: RunOptions): Promise<ExecuteAnswer>;
  /** A request run and read to its end. */
  read(request: object | string, options?: RunOptions): Promise<Whole>;
  cancel(runId: string): Promise<boolean>;
  tree<Answer>(request: object, options?: CallOptions): Promise<Answer>;
  close(): Promise<void>;
}

export async function openSession(spreadsheet: FakeSpreadsheet, opening: Opening = {}): Promise<Session> {
  const google = await fakeGoogle(spreadsheet);
  const record = served(google.port);
  const { handle } = await record.open(openContext(opening)).catch(async (error: unknown) => {
    await google.close();
    throw error;
  });
  const execute = (request: object | string, { page = { unlimited: true }, runId, ...call }: RunOptions = {}) => {
    const statement = typeof request === "string" ? request : JSON.stringify(request);
    return record.console!.execute!(
      handle,
      { statement, page, ...(runId === undefined ? {} : { runId }) },
      callContext(call),
    );
  };
  return {
    google,
    record,
    handle,
    execute,
    read: async (request, options) => wholeOf(await execute(request, options)),
    cancel: async (runId) => (await record.console!.cancel!(handle, { runId }, callContext())).cancelled,
    tree: async <Answer>(request: object, options?: CallOptions) =>
      (await record.objects!.tree!(handle, request as never, callContext(options))) as Answer,
    async close() {
      await record.close(handle, callContext());
      await google.close();
    },
  };
}
