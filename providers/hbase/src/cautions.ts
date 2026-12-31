/** Test Connection's caution: region servers that are dead. A write is never tried for one. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { countDead } from "./monitoring";

export async function checkCautions(send: Send): Promise<readonly CheckCaution[]> {
  const dead = (await countDead(send)) ?? 0;
  if (dead === 0) return [];
  const subject = dead === 1 ? "One region server is dead: its" : `${dead} region servers are dead: their`;
  const text = `${subject} regions are moved to others, and some may not answer meanwhile.`;
  return [{ id: "dead-region-servers", text }];
}
