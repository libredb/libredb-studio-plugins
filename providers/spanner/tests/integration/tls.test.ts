/**
 * A connection to Google Cloud, against a server of this process that has a certificate for Google's name from an
 * authority made for the test. The package runs in a Node.js process that trusts that authority through
 * NODE_EXTRA_CA_CERTS, since the package takes no certificate of its own; only the address and the sign-in's transport
 * are replaced, by the package's own seam for its tests.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ServerCredentials } from "@grpc/grpc-js";
import { SENTENCES } from "../../src/refusals";
import { inChild } from "../helpers/child";
import { ACCESS_TOKEN, authorizedUser, serviceAccount } from "../helpers/credentials";
import { type FakeSpanner, type Script, startSpanner, stopServers, table } from "../helpers/fake-spanner";
import { makeTlsMaterial } from "../helpers/tls-material";

const MATERIAL = makeTlsMaterial();
const BOUND_MS = 60_000;
afterEach(stopServers);
afterAll(() => MATERIAL.remove());

const IMPORTS = `
import { spannerProviderImpl } from "./provider";
import { FakeTokenEndpoint } from "../tests/helpers/fake-token-endpoint";
import { callContext, openContext, refusalOf, rowsOf } from "../tests/helpers/served";`;

interface Outcome {
  readonly told?: { readonly kind: string; readonly message: string };
  readonly rows?: readonly (readonly unknown[])[];
  /** How often a token was asked for. */
  readonly tokens: number;
}

/** Opens a connection to `fake` with `password` in a process of its own, and runs `sql` on it. */
async function run(fake: FakeSpanner, password: string, sql = "SELECT 1", trusts = true): Promise<Outcome> {
  const given = JSON.stringify({ password, sql, port: fake.port });
  const body = `
    const { password, sql, port } = ${given};
    const endpoint = new FakeTokenEndpoint();
    const impl = spannerProviderImpl({
      pace: 0.01,
      google: { host: "127.0.0.1", port, createTransport: endpoint.createTransport },
    });
    const outcome = {};
    const opened = await impl.open(openContext({ connection: { password } })).then(
      ({ handle }) => handle,
      (error) => void (outcome.failure = error),
    );
    if (opened === undefined) outcome.told = await refusalOf(Promise.reject(outcome.failure));
    else {
      const page = { unlimited: true };
      const answer = impl.console.execute(opened, { statement: sql, page }, callContext()).then(rowsOf);
      await answer.then((rows) => (outcome.rows = rows), () => undefined);
      if (outcome.rows === undefined) outcome.told = await refusalOf(answer);
      await impl.close(opened, callContext());
    }
    delete outcome.failure;
    process.stdout.write(JSON.stringify({ ...outcome, tokens: endpoint.requests.length }));`;
  const env: Record<string, string> = trusts ? { NODE_EXTRA_CA_CERTS: join(MATERIAL.directory, "ca.crt") } : {};
  return JSON.parse(await inChild(IMPORTS, body, 256, 30_000, env)) as Outcome;
}

const DIALECT = table({ option_value: "STRING" }, [["GOOGLE_STANDARD_SQL"]]);
const overTls = (script: Script = {}, certificate = "server") =>
  startSpanner({
    ...script,
    answer: (sql, received) => (/database_dialect/i.test(sql) ? DIALECT : script.answer?.(sql, received)),
    credentials: ServerCredentials.createSsl(null, [
      {
        private_key: Buffer.from(MATERIAL.pem(`${certificate}.key`)),
        cert_chain: Buffer.from(MATERIAL.pem(`${certificate}.crt`)),
      },
    ]),
  });

describe("the certificate", () => {
  test(
    "for Google's name from a trusted authority is taken, whatever address was dialled",
    async () => {
      const fake = await overTls();
      expect(await run(fake, ACCESS_TOKEN)).toEqual({ rows: [[1]], tokens: 0 });
      expect(fake.sessions.size).toBe(0);
    },
    BOUND_MS,
  );

  test.each([
    ["from an authority nobody trusts", "server", false],
    ["for another name", "elsewhere", true],
  ])(
    "%s ends the open, and nothing arrives",
    async (_what, certificate, trusts) => {
      const fake = await overTls({}, certificate);
      const { told } = await run(fake, ACCESS_TOKEN, "SELECT 1", trusts);
      expect(told).toEqual({ kind: "connection", message: SENTENCES.certificate });
      expect(fake.received).toEqual([]);
    },
    BOUND_MS,
  );

  test(
    "is asked for: a server without TLS gets no token",
    async () => {
      const fake = await startSpanner();
      expect((await run(fake, ACCESS_TOKEN)).told?.kind).toBe("connection");
      expect(fake.received).toEqual([]);
    },
    BOUND_MS,
  );
});

describe("the token", () => {
  test(
    "goes with every call, one for all of them, and the project that is billed only where the file names one",
    async () => {
      for (const [password, token, quota] of [
        [ACCESS_TOKEN, ACCESS_TOKEN, undefined],
        [serviceAccount({ quota_project_id: "other-project" }), "ya29.made-token-number-1", undefined],
        [authorizedUser(), "ya29.made-token-number-1", undefined],
        [authorizedUser({ quota_project_id: "billed-project" }), "ya29.made-token-number-1", "billed-project"],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- one process after the other.
        const fake = await overTls();
        // oxlint-disable-next-line no-await-in-loop -- as above.
        const { rows, tokens } = await run(fake, password, "UPDATE T SET a = 1 WHERE true");
        expect({ rows, tokens }).toEqual({ rows: [], tokens: password === ACCESS_TOKEN ? 0 : 1 });
        expect(fake.received.map(({ name }) => name)).toContain("Commit");
        for (const { metadata } of fake.received) {
          expect(metadata.authorization).toBe(`Bearer ${token}`);
          expect(metadata["x-goog-user-project"]).toBe(quota as never);
        }
      }
    },
    BOUND_MS,
  );

  test(
    "that Google refuses is made once more for a call that reads",
    async () => {
      const fake = await overTls({
        fate: (_name, _nth, { metadata }) =>
          metadata.authorization === "Bearer ya29.made-token-number-1" ? { status: 16, details: "expired" } : undefined,
      });
      expect(await run(fake, serviceAccount())).toEqual({ rows: [[1]], tokens: 2 });
    },
    BOUND_MS,
  );

  test(
    "that Google goes on refusing is asked for twice and no more",
    async () => {
      const fake = await overTls({ fate: () => ({ status: 16, details: "no" }) });
      expect(await run(fake, serviceAccount())).toEqual({
        told: { kind: "authentication", message: SENTENCES.token },
        tokens: 2,
      });
      expect(fake.received).toHaveLength(2);
    },
    BOUND_MS,
  );

  test(
    "that was pasted is not made again",
    async () => {
      const fake = await overTls({ fate: () => ({ status: 16, details: "no" }) });
      expect((await run(fake, ACCESS_TOKEN)).told?.kind).toBe("authentication");
      expect(fake.received).toHaveLength(1);
    },
    BOUND_MS,
  );

  test.each([
    ["Commit", "UPDATE T SET a = 1 WHERE true"],
    ["UpdateDatabaseDdl", "DROP TABLE T"],
  ] as const)(
    "refused at %s is told, and the call goes out once",
    async (call, sql) => {
      const fake = await overTls({
        looks: 0,
        fate: (name) => (name === call ? { status: 16, details: "no" } : undefined),
      });
      const { told, tokens } = await run(fake, serviceAccount(), sql);
      expect({ kind: told?.kind, tokens }).toEqual({ kind: "authentication", tokens: 1 });
      expect(fake.count(call)).toBe(1);
      expect(fake.written).toEqual([]);
      expect(fake.changes.size).toBe(0);
      expect(fake.open).toBe(0);
    },
    BOUND_MS,
  );

  test.each([
    ["Commit", "INSERT INTO t (id) VALUES (1)", "The statement was rolled back. Nothing was written.", true],
    ["UpdateDatabaseDdl", "DROP TABLE t", "The statement was cancelled before it was sent.", false],
  ] as const)(
    "that is being made while the user stops: no %s leaves after the stop",
    // The rollback needs the token too; a schema change that was not sent waits for nothing.
    async (call, sql, message, waits) => {
      const fake = await overTls({
        // The write's statement takes until its token is renewed at the commit.
        fate: async (name) => {
          if (name === "ExecuteStreamingSql" && fake.count("BeginTransaction") > 0) await Bun.sleep(1_700);
          return undefined;
        },
      });
      const body = `
        const asked = Promise.withResolvers();
        let isMade = false;
        // Renewed 60 s before its end, so 1.5 s after it was made, and the second one takes a second.
        const endpoint = new FakeTokenEndpoint(async (nth) => {
          if (nth > 1) {
            asked.resolve();
            await new Promise((resolve) => setTimeout(resolve, 1_000));
            isMade = true;
          }
          return { body: { access_token: "ya29.made-" + nth, expires_in: 61.5, token_type: "Bearer" } };
        });
        const impl = spannerProviderImpl({
          pace: 0.01,
          google: { host: "127.0.0.1", port: ${fake.port}, createTransport: endpoint.createTransport },
        });
        const { handle } = await impl.open(openContext({ connection: { password: ${JSON.stringify(serviceAccount())} } }));
        if (${call === "UpdateDatabaseDdl"}) await new Promise((resolve) => setTimeout(resolve, 1_700));
        const request = { statement: ${JSON.stringify(sql)}, page: { unlimited: true }, runId: "run" };
        const told = refusalOf(impl.console.execute(handle, request, callContext()));
        await asked.promise;
        const { cancelled } = await impl.console.cancel(handle, { runId: "run" }, callContext());
        const outcome = { cancelled, ...(await told), waited: isMade };
        await impl.close(handle, callContext());
        process.stdout.write(JSON.stringify(outcome));`;
      const env = { NODE_EXTRA_CA_CERTS: join(MATERIAL.directory, "ca.crt") };
      expect(JSON.parse(await inChild(IMPORTS, body, 256, 30_000, env))).toEqual({
        cancelled: true,
        kind: "cancelled",
        message,
        waited: waits,
      });
      expect(fake.count(call)).toBe(0);
      expect(fake.written).toEqual([]);
      expect(fake.changes.size).toBe(0);
      expect(fake.open).toBe(0);
    },
    BOUND_MS,
  );
});
