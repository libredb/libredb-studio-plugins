/** An open connection of the served record to a scripted server, and its editor. */
import type { KeyScanRequest, PageBound } from "@libredb/provider-sdk/calls";
import type { CallBounds } from "../../src/client";
import { after, scripted } from "./line";
import { callContext, openContext, type Opening, type ReadResult, readAll, served } from "./served";
import type { Script, ScriptedServer } from "./zookeeper-server";

export interface TestSession {
  readonly server: ScriptedServer;
  readonly provider: ReturnType<typeof served>;
  readonly handle: Awaited<ReturnType<ReturnType<typeof served>["open"]>>["handle"];
  /** Runs `statement` as the editor does, and reads the rows of its page. */
  run(statement: string, page?: PageBound, runId?: string, signal?: AbortSignal): Promise<ReadResult>;
  /** Asks for one level, unless `level` says otherwise. */
  scan(request: Partial<Omit<KeyScanRequest, "level">> & { readonly level?: boolean }): Promise<ScanAnswer>;
  close(): Promise<void>;
  /** The requests of nodes since the last call of this, by their names. */
  asked(): readonly string[];
}

type Scan = NonNullable<NonNullable<ReturnType<typeof served>["objects"]>["keyScan"]>;
export type ScanAnswer = Awaited<ReturnType<Scan>>;

export async function session(script: Script = {}, opening: Opening = {}, bounds?: CallBounds): Promise<TestSession> {
  const server = await scripted(script);
  const provider = served(bounds);
  const { handle } = await provider.open(openContext(server.port, opening));
  let isOpen = true;
  const close = async (): Promise<void> => {
    if (!isOpen) return;
    isOpen = false;
    await provider.close(handle, callContext());
  };
  after(close);
  let seen = 0;
  const asked = (): readonly string[] => {
    const names = server.names().slice(seen);
    seen += names.length;
    return names;
  };
  asked();
  return {
    server,
    provider,
    handle,
    close,
    asked,
    async run(statement, page = { limit: 500, offset: 0 }, runId, signal) {
      const answer = await provider.console?.execute?.(
        handle,
        { statement, page, ...(runId === undefined ? {} : { runId }) },
        callContext(signal === undefined ? {} : { signal }),
      );
      if (answer === undefined) throw new Error("execute is not served");
      return readAll(answer, "unlimited" in page ? undefined : page.limit);
    },
    async scan(request) {
      const scan = provider.objects?.keyScan;
      if (scan === undefined) throw new Error("keyScan is not served");
      const { level = true, ...rest } = request;
      return scan(handle, { cursor: "0", count: 200, ...(level ? { level } : {}), ...rest }, callContext());
    },
  };
}
