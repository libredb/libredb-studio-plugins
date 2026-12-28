/**
 * The built bundle under Node.js, as Studio's released image runs it: importing it loads no driver, an open loads it,
 * and the record reads the captured server, a unary answer and a stream window.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPackage } from "../../build-steps.mjs";
import { capturedAnswers, IDS } from "../helpers/captured";
import { TENANT_KEY } from "../helpers/connection";
import { type FakeServer, startFakeServer } from "../helpers/fake-server";
import { readUnderNode } from "../helpers/node-child";

const BOUND_MS = 120_000;
let outdir = "";
let server: FakeServer | undefined;

beforeAll(async () => {
  outdir = mkdtempSync(path.join(tmpdir(), "chirpstack-node-runtime-"));
  await buildPackage({ outdir, metafile: undefined });
  server = await startFakeServer(capturedAnswers());
}, BOUND_MS);

afterAll(() => {
  server?.stop();
  rmSync(outdir, { recursive: true, force: true });
});

describe("the built bundle under Node.js", () => {
  test(
    "loads its driver at the first open and reads the captured server",
    async () => {
      const connection = { host: "127.0.0.1", port: server?.port, password: TENANT_KEY, database: IDS.tenant };
      const requests = [{ read: "gateways" }, { read: "deviceEvents", device: IDS.device, seconds: 1 }];
      const { tables, shown, ...loading } = await readUnderNode(outdir, { connection }, requests, IDS.tenant);
      expect(loading).toEqual({ bun: null, afterImport: false, afterOpen: true });
      // Health, the overview, and nine objects with a source each.
      expect(shown).toHaveLength(2 + 9 * 2);
      expect(tables[0]?.[0]).toMatchObject({ gateway_id: IDS.gateway, name: "mast-1", state: "ONLINE" });
      expect(tables[1]?.[0]).toMatchObject({ event: "up", data_hex: "00d25a" });
    },
    BOUND_MS,
  );
});
