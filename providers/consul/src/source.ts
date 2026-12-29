/** A key as its source, what is stored under it and its figures; and a node, with its services and its checks. */
import {
  applySourceBound,
  indentedJson,
  type ObjectSourceDocument,
  type ObjectSourcePart,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { checksIn, entriesIn, isThere, type KvEntry, nodeServicesIn } from "./answers";
import type { Send } from "./client";
import { ConsulError, isOfOneAnswer, refusedBeforeSend } from "./errors";
import { keyRefusal } from "./keys";
import { nameOf } from "./objects";
import { shownName } from "./shown";
import { bytesOf, isText, numberCell, textCell } from "./values";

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
function valuePart(data: Buffer): ObjectSourcePart {
  const part = { id: "value", label: "Value" };
  if (data.length === 0) return { ...part, unavailable: "This key has an empty value.", statement: true };
  const text = isText(data) ? data.toString("utf8") : undefined;
  if (text === undefined || text.trim() === "") {
    const value =
      text === undefined ? { encoding: "base64", value: data.toString("base64") } : { encoding: "utf8", value: text };
    return rendered(part.id, part.label, { bytes: data.length, ...value });
  }
  const bounded = applySourceBound(text, SOURCE_CHARACTER_LIMIT);
  return { ...part, ...bounded, language: isJson(text) ? "json" : "text", form: "complete", origin: "stored" };
}

const entryPart = ({ key, flags, createIndex, modifyIndex, lockIndex, session }: KvEntry): ObjectSourcePart =>
  rendered("entry", "Entry", {
    key,
    flags: numberCell(flags),
    createIndex: numberCell(createIndex),
    modifyIndex: numberCell(modifyIndex),
    lockIndex: numberCell(lockIndex),
    session: textCell(session),
  });

async function partsOfKey(send: Send, path: readonly string[]): Promise<ObjectSourceDocument["parts"]> {
  const [key = "", ...rest] = path;
  const wrong = rest.length > 0 ? "A key is named by its whole name alone." : keyRefusal(key);
  if (wrong !== undefined) throw refusedBeforeSend(wrong);
  const entry = entriesIn((await send({ name: "read", keys: [key] })).body).find((each) => each.key === key);
  if (entry === undefined) throw new ConsulError("permission", `This token may not read the key ${shownName(key)}.`);
  if (!isThere(entry)) throw new ConsulError("query", `The key ${shownName(key)} does not exist.`);
  return [valuePart(bytesOf(entry.value)), entryPart(entry)];
}

/** What a request for a part of a node answers, or why that one answer cannot be shown. */
async function askedPart<Read>(
  work: Promise<Read>,
): Promise<{ readonly read: Read } | { readonly refusal: ConsulError }> {
  try {
    return { read: await work };
  } catch (error) {
    if (!isOfOneAnswer(error)) throw error;
    return { refusal: error };
  }
}

async function partsOfNode(send: Send, path: readonly string[]): Promise<ObjectSourceDocument["parts"]> {
  const node = nameOf(path);
  const [facts, checks] = await Promise.all([
    askedPart(send({ name: "nodeServices", node }).then(({ body }) => nodeServicesIn(body))),
    askedPart(send({ name: "healthNode", node }).then(({ body }) => checksIn(body))),
  ]);
  if ("refusal" in facts && "refusal" in checks) throw facts.refusal;
  // The server answers a node this token may not read as one that is not there.
  if ("read" in facts && facts.read === undefined) {
    throw new ConsulError("query", `The node ${shownName(node)} does not exist, or it may not be read.`);
  }
  const part = (id: string, label: string, asked: { readonly refusal: ConsulError } | { readonly value: unknown }) =>
    "refusal" in asked ? { id, label, unavailable: asked.refusal.message } : rendered(id, label, asked.value);
  return [
    part("node", "Node", "refusal" in facts ? facts : { value: facts.read?.node }),
    part("services", "Services", "refusal" in facts ? facts : { value: facts.read?.services }),
    part("checks", "Checks", "refusal" in checks ? checks : { value: checks.read }),
  ];
}

export async function readSource(send: Send, path: readonly string[], kind: string): Promise<ObjectSourceDocument> {
  if (kind === "key") return { path, kind, parts: await partsOfKey(send, path) };
  if (kind === "node") return { path, kind, parts: await partsOfNode(send, path) };
  throw refusedBeforeSend("Only a key and a node of Consul have a source.");
}
