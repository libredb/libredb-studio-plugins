/**
 * The XML of the blob and the queue service: three lists with the place they go on from, the messages of a peek, and
 * the document an error is written in. A list is read one element at a time and each becomes what the caller makes of
 * it at once, so an answer of many thousands is never held as a tree.
 *
 * The element that holds the list is looked for by name: the queue service answers the request for a list of
 * containers with a list of queues.
 */
import { readXml, walkXml, type XmlElement, type XmlRefusal } from "@libredb/provider-sdk/xml";
import type { Service } from "./account-host";
import { AzureError, notAzure } from "./errors";

/** A list of 1,000 blobs with all that include brings holds some 50,000, and each kept one takes its own memory. */
const ELEMENTS_MAX = 125_000;
const BOUNDS = Object.freeze({
  maxDepth: 8,
  maxElements: ELEMENTS_MAX,
  maxAttributes: 4,
  maxNameLength: 256,
  maxTextLength: 65_536,
  maxAttributeLength: 2_048,
});

const TOO_MANY_PARTS = `The answer holds more than ${ELEMENTS_MAX.toLocaleString("en-US")} parts, the most one request may take. Set a smaller limit.`;
const FORBIDDEN_SIGN =
  "The answer holds a sign that XML does not allow, so it cannot be read. Set a smaller limit to read what stands before it.";

function refused(reason: XmlRefusal, service: Service): AzureError {
  if (reason === "too-many-elements") return new AzureError("byte-budget-refusal", TOO_MANY_PARTS);
  if (reason === "character") return new AzureError("query", FORBIDDEN_SIGN);
  return notAzure(service);
}

export function childOf(holder: XmlElement | undefined, name: string): XmlElement | undefined {
  return holder?.children.find((child) => child.name === name);
}

/** The text of a child, undefined where there is none or it is empty. */
export function textOf(holder: XmlElement | undefined, name: string): string | undefined {
  return childOf(holder, name)?.text || undefined;
}

/** The name of what a list names, which the service may write in its percent form and then says so. */
export function nameOf(element: XmlElement, service: Service): string {
  const name = childOf(element, "Name");
  if (name === undefined || name.text === "") throw notAzure(service);
  if (name.attributes.Encoded !== "true") return name.text;
  try {
    return decodeURIComponent(name.text);
  } catch {
    throw notAzure(service);
  }
}

/** The names and values of what a person wrote beside an object; a name that stands there twice has both values. */
export function metadataOf(element: XmlElement): Readonly<Record<string, string>> | undefined {
  const found = new Map<string, string[]>();
  for (const { name, text } of childOf(element, "Metadata")?.children ?? []) {
    const values = found.get(name);
    if (values === undefined) found.set(name, [text]);
    else values.push(text);
  }
  if (found.size === 0) return undefined;
  return Object.fromEntries([...found].map(([name, values]) => [name, values.join(", ")]));
}

export interface Listed<Item> {
  readonly items: readonly Item[];
  /** Where the list goes on, undefined at its end. */
  readonly next: string | undefined;
}

interface ListForm<Item> {
  readonly service: Service;
  /** The element that holds the list, and the elements in it that are read. */
  readonly list: "Containers" | "Blobs" | "Queues";
  readonly items: readonly string[];
  readonly read: (element: XmlElement) => Item;
}

/** The items of a list and where it goes on. */
export function readList<Item>(bytes: Uint8Array, { service, list, items, read }: ListForm<Item>): Listed<Item> {
  const found: Item[] = [];
  let next: string | undefined;
  let isList = false;
  let inList = false;
  const walked = walkXml(bytes, BOUNDS, {
    open(name, _attributes, depth) {
      if (depth === 1 && name !== "EnumerationResults") throw notAzure(service);
      if (depth === 2) inList = name === list;
      if (depth === 2 && inList) isList = true;
      return (depth === 2 && name === "NextMarker") || (depth === 3 && inList && items.includes(name))
        ? "keep"
        : "pass";
    },
    kept(element) {
      if (element.name === "NextMarker") next = element.text || undefined;
      else found.push(read(element));
    },
  });
  if (!walked.ok) throw refused(walked.reason, service);
  if (!isList) throw notAzure(service);
  return { items: found, next };
}

/** The messages a peek answers, each as `read` makes of it. */
export function readMessages<Message>(bytes: Uint8Array, read: (element: XmlElement) => Message): readonly Message[] {
  const found: Message[] = [];
  const walked = walkXml(bytes, BOUNDS, {
    open(name, _attributes, depth) {
      if (depth === 1 && name !== "QueueMessagesList") throw notAzure("queue");
      return depth === 2 && name === "QueueMessage" ? "keep" : "pass";
    },
    kept: (element) => void found.push(read(element)),
  });
  if (!walked.ok) throw refused(walked.reason, "queue");
  return found;
}

/** The code and the message of an error document, undefined for any other text. */
export function readErrorDocument(bytes: Uint8Array): { readonly code: string; readonly message: string } | undefined {
  const read = readXml(bytes, BOUNDS);
  if (!read.ok || read.root.name !== "Error") return undefined;
  const code = textOf(read.root, "Code");
  return code === undefined ? undefined : { code, message: textOf(read.root, "Message") ?? "" };
}
