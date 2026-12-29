/** What Test Connection says of a connection that works. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { ConnectionAccess } from "./connection-options";

export function cautionsOf(access: ConnectionAccess, readOnly: boolean): readonly CheckCaution[] {
  const cautions: CheckCaution[] = [];
  if (access.kind === "emulator") {
    cautions.push({
      id: "emulator",
      text: "This is an emulator. It is reached in plain text, without a sign-in.",
    });
  } else if (access.credentials.type === "access_token") {
    cautions.push({
      id: "access-token",
      text: "An access token lasts an hour at most. After that every statement is refused until a new one is pasted.",
    });
  }
  if (readOnly) {
    cautions.push({
      id: "read-only-views",
      text: "A view can call a model or a remote function. For a guarantee use the role Cloud Spanner Database Reader.",
    });
  }
  return cautions;
}
