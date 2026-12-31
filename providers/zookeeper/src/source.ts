/** A node as its source: what is stored in it, its figures and its access list. */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import type { Reader } from "./client";
import { hasCode, refusedBeforeSend } from "./errors";
import { pathRefusal } from "./paths";
import { CODES } from "./refusals";
import { ACCESS_COLUMNS, STAT_COLUMNS, statRow } from "./rows";
import { accessCells, isText } from "./values";
import type { Row } from "./pages";

const NO_DATA = "This node has no data.";
const EMPTY = "The data of this node is empty.";

const named = (columns: readonly string[], row: Row): object =>
  Object.fromEntries(columns.map((name, at) => [name, row[at]]));

const rendered = (id: string, label: string, value: unknown): ObjectSourcePart => ({
  id,
  label,
  ...applySourceBound(indentedJson(value), SOURCE_CHARACTER_LIMIT),
  language: "json",
  form: "partial",
  origin: "rendered",
});

/** Whether `text` is JSON. One that is longer than what is shown is not read for this. */
function isJson(text: string): boolean {
  if (text.length > SOURCE_CHARACTER_LIMIT) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** The stored text as it is, or the bytes that are none as JSON. */
function dataPart(data: Buffer | null): ObjectSourcePart {
  const part = { id: "data", label: "Data" };
  if (data === null) return { ...part, unavailable: NO_DATA, statement: true };
  if (data.length === 0) return { ...part, unavailable: EMPTY, statement: true };
  const text = isText(data) ? data.toString("utf8") : undefined;
  if (text === undefined || text.trim() === "") {
    const value =
      text === undefined ? { encoding: "base64", value: data.toString("base64") } : { encoding: "utf8", value: text };
    return rendered(part.id, part.label, { ...value, dataLength: data.length });
  }
  const bounded = applySourceBound(text, SOURCE_CHARACTER_LIMIT);
  return { ...part, ...bounded, language: isJson(text) ? "json" : "text", form: "complete", origin: "stored" };
}

/** A part, and why the user may not read it. */
interface Asked {
  readonly part: ObjectSourcePart;
  readonly refusal?: unknown;
}

async function partOf(id: string, label: string, work: () => Promise<ObjectSourcePart>): Promise<Asked> {
  try {
    return { part: await work() };
  } catch (error) {
    if (!hasCode(error, CODES.noAuth)) throw error;
    return { part: { id, label, unavailable: error.message }, refusal: error };
  }
}

export async function readSource(
  reader: Reader,
  names: readonly string[],
  kind: string,
): Promise<ObjectSourceDocument> {
  const [path = ""] = names;
  const wrong = names.length === 1 ? pathRefusal(path) : "A node is named by its path alone.";
  if (wrong !== undefined) throw refusedBeforeSend(`${wrong} Nothing was sent.`);
  const [data, stat, access] = await Promise.all([
    partOf("data", "Data", async () => dataPart((await reader.read({ name: "getData", path })).data)),
    partOf("stat", "Stat", async () =>
      rendered("stat", "Stat", named(STAT_COLUMNS, statRow(path, await reader.read({ name: "exists", path })))),
    ),
    partOf("access", "Access list", async () => {
      const entries = (await reader.read({ name: "getAcl", path })).access;
      return rendered(
        "access",
        "Access list",
        entries.map((entry) => named(ACCESS_COLUMNS, accessCells(entry))),
      );
    }),
  ]);
  if ([data, stat, access].every(({ refusal }) => refusal !== undefined)) throw data.refusal;
  return { path: names, kind, parts: [data.part, stat.part, access.part] };
}
