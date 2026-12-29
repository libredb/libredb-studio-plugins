/** What Test Connection says beside a successful open. */
import { expect, test } from "bun:test";
import { cautionsOf } from "../../src/cautions";
import type { WarehouseState } from "../../src/opening";

const STATE: WarehouseState = {
  name: "w",
  state: "RUNNING",
  size: "2X-Small",
  type: "PRO",
  serverless: true,
  clusters: 1,
  autoStopMinutes: 10,
  channel: undefined,
  version: undefined,
};
const of = (state: WarehouseState | undefined, readOnly = false, signIn: "token" | "oauth" = "token") =>
  cautionsOf({ state, readOnly, signIn });
const ids = (...args: Parameters<typeof of>) => of(...args).map(({ id }) => id);

test("a running warehouse that stops by itself needs none", () => {
  expect(of(STATE)).toEqual([]);
  expect(of({ ...STATE, state: "STARTING" })).toEqual([]);
});

test("a stopped one is started by the first statement, a click on a table among them", () => {
  for (const state of ["STOPPED", "STOPPING"]) {
    expect(of({ ...STATE, state })).toEqual([
      {
        id: "starts-warehouse",
        text: "The warehouse is stopped. The first statement starts it, a click on a table too, and it is billed until it stops by itself after 10 minutes.",
      },
    ]);
  }
  expect(of({ ...STATE, state: "STOPPED", autoStopMinutes: undefined })[0]?.text).toEndWith(
    "until it stops by itself.",
  );
  expect(of({ ...STATE, state: "STOPPED", autoStopMinutes: 1 })[0]?.text).toEndWith("after 1 minute.");
});

test("one that never stops is billed until somebody stops it", () => {
  expect(of({ ...STATE, autoStopMinutes: 0 })).toEqual([
    { id: "no-auto-stop", text: "This warehouse never stops by itself, so it is billed until somebody stops it." },
  ]);
  const [first, second] = of({ ...STATE, state: "STOPPED", autoStopMinutes: 0 });
  expect([first?.id, second?.id]).toEqual(["starts-warehouse", "no-auto-stop"]);
  expect(first?.text).not.toContain("stops by itself");
});

test("one the token may not read", () => {
  expect(of(undefined)).toEqual([
    {
      id: "warehouse-not-read",
      text: "This token may not read the warehouse, so its state and its time to stop are not shown. A statement starts it when it is stopped.",
    },
  ]);
});

test("read-only with a personal access token stands on the package's own check", () => {
  expect(ids(STATE, true)).toEqual(["own-check-only"]);
  expect(of(STATE, true)[0]?.text).toBe(
    "Read-only stands on the package's own check here. A principal with SELECT alone is the guarantee.",
  );
  expect(ids(STATE, true, "oauth")).toEqual([]);
});
