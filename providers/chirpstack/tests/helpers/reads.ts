/** The reads of one call over the real client and the fake server, for the modules under the record. */
import { afterEach } from "bun:test";
import { readConnection } from "../../src/connection-options";
import { openClient } from "../../src/grpc-client";
import { type Reads, readsOf } from "../../src/reads";
import { capturedAnswers } from "./captured";
import { openContext, TENANT_KEY } from "./connection";
import { type Answers, type FakeServer, startFakeServer } from "./fake-server";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

export async function captures(
  key = TENANT_KEY,
  answers: Answers = {},
): Promise<{ readonly server: FakeServer; readonly reads: Reads }> {
  const server = await startFakeServer({ ...capturedAnswers(), ...answers });
  const options = readConnection(openContext({ connection: { port: server.port, password: key } }));
  const client = openClient(options);
  cleanups.push(() => {
    client.close();
    server.stop();
  });
  const reads = readsOf(
    client,
    { deadline: Date.now() + 20_000, signal: AbortSignal.timeout(20_000) },
    options.facts.secretForms,
  );
  return { server, reads };
}
