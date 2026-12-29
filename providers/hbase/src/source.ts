/** A table as its source: its families with their settings, and its regions. */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { regionsIn } from "./answers";
import { shownBytes } from "./bytes";
import type { Send } from "./client";
import { isOfOneAnswer } from "./errors";
import { tableAt } from "./objects";
import { schemaOf } from "./tables";

const MAX_REGIONS = 1_000;

const rendered = (id: string, label: string, value: unknown): ObjectSourcePart => ({
  id,
  label,
  ...applySourceBound(indentedJson(value), SOURCE_CHARACTER_LIMIT),
  language: "json",
  form: "partial",
  origin: "rendered",
});

/** The regions by their first key. The name of one repeats the keys, so it is left out. */
async function regionsPart(send: Send, table: string): Promise<ObjectSourcePart> {
  const part = { id: "regions", label: "Regions" };
  try {
    const regions = [...regionsIn((await send({ name: "regions", table })).body)].sort((left, right) =>
      Buffer.compare(left.start, right.start),
    );
    const left = regions.length - MAX_REGIONS;
    return rendered(part.id, part.label, {
      regions: regions.slice(0, MAX_REGIONS).map(({ id, start, end, location }) => ({
        id,
        startKey: shownBytes(start),
        endKey: shownBytes(end),
        location,
      })),
      ...(left > 0 ? { regionsLeftOut: left } : {}),
    });
  } catch (error) {
    if (!isOfOneAnswer(error)) throw error;
    return { ...part, unavailable: error.message };
  }
}

export async function readSource(send: Send, path: readonly string[], kind: string): Promise<ObjectSourceDocument> {
  const table = tableAt(path, kind);
  const [{ body }, regions] = await Promise.all([schemaOf(send, table), regionsPart(send, table)]);
  return { path, kind, parts: [rendered("schema", "Schema", body), regions] };
}
