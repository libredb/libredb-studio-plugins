/**
 * Test Connection's cautions: a key that works and shows an empty tree, and why, since the two causes look the same.
 */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { mayListTables } from "./monitoring";

export async function checkCautions(send: Send, region: string): Promise<readonly CheckCaution[]> {
  const { allowed, empty } = await mayListTables(send);
  if (!allowed) {
    return [
      {
        id: "tables-not-listed",
        text: "This key may not list tables, so the tree stays empty. Allow dynamodb:ListTables, or name the table in the editor.",
      },
    ];
  }
  if (!empty) return [];
  return [
    {
      id: "no-tables",
      text: `This key lists no table in ${region}. On AWS, check that Host names the right region.`,
    },
  ];
}
