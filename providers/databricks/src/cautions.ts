/** What Test Connection says beside a successful open, from what the open read; it sends nothing. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { SignIn } from "./connection-options";
import type { WarehouseState } from "./opening";

interface CautionInput {
  /** The warehouse as the open read it, undefined where the token may not. */
  readonly state: WarehouseState | undefined;
  readonly readOnly: boolean;
  readonly signIn: SignIn["kind"];
}

const NOT_READ =
  "This token may not read the warehouse, so its state and its time to stop are not shown. A statement starts it when it is stopped.";
const NEVER_STOPS = "This warehouse never stops by itself, so it is billed until somebody stops it.";
const OWN_CHECK = "Read-only stands on the package's own check here. A principal with SELECT alone is the guarantee.";

function starts({ autoStopMinutes: minutes }: WarehouseState): string {
  const started = "The warehouse is stopped. The first statement starts it, a click on a table too";
  if (minutes === 0) return `${started}.`;
  const after = minutes === undefined ? "" : ` after ${minutes} minute${minutes === 1 ? "" : "s"}`;
  return `${started}, and it is billed until it stops by itself${after}.`;
}

export function cautionsOf({ state, readOnly, signIn }: CautionInput): readonly CheckCaution[] {
  const cautions: CheckCaution[] = [];
  if (state === undefined) cautions.push({ id: "warehouse-not-read", text: NOT_READ });
  else {
    if (state.state === "STOPPED" || state.state === "STOPPING") {
      cautions.push({ id: "starts-warehouse", text: starts(state) });
    }
    if (state.autoStopMinutes === 0) cautions.push({ id: "no-auto-stop", text: NEVER_STOPS });
  }
  // A service principal's statements carry a token Databricks runs reads alone for, so the check is not alone there.
  if (readOnly && signIn === "token") cautions.push({ id: "own-check-only", text: OWN_CHECK });
  return cautions;
}
