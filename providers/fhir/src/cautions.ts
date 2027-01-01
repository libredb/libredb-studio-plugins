/** Test Connection's cautions: what the sign-in may not do, and what the server does not hold to. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { asSentence } from "./errors";
import { askCount, type Opened } from "./opening";

/** A filter of no server. */
const UNKNOWN = ["libredb-unknown-filter", "1"] as const;

const PASSES_OVER: CheckCaution = Object.freeze({
  id: "passes-over-filters",
  text: "This server passes over a filter it does not know, although it is asked not to. The package checks each name by the server's description, and a filter the server states and does not use cannot always be told.",
});

export async function checkCautions(send: Send, { tried, trial }: Opened): Promise<readonly CheckCaution[]> {
  if (trial.took === "sign-in") {
    const text = `This sign-in may not search ${tried}, so it may see a part of the kinds only. For one it may not see, a server can refuse or answer no record.`;
    return [{ id: "partial-sign-in", text }];
  }
  const cautions: CheckCaution[] = [];
  if (trial.took === "no-count") {
    const text = `This server refused to count ${tried} without a filter: ${asSentence(trial.said)} It took the sign-in.`;
    cautions.push({ id: "count-refused", text });
  }
  const probed = await askCount(send, tried, UNKNOWN);
  return probed.took === "count" ? [...cautions, PASSES_OVER] : cautions;
}
