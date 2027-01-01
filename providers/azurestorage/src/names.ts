/**
 * The one key space of the Keys panel, whose keys are a container, a slash and the name of a blob, and what the last
 * part of a blob's name is called as a file.
 */
import { CONTENT_TEXT_MAX } from "@libredb/provider-sdk/calls";
import { refusedBeforeSend } from "./errors";

export interface BlobAddress {
  readonly container: string;
  readonly blob: string;
}

/** The container and the rest of a key; a text without a slash is the beginning of a container's name. */
export function splitKey(key: string): BlobAddress | undefined {
  const slash = key.indexOf("/");
  return slash < 0 ? undefined : { container: key.slice(0, slash), blob: key.slice(slash + 1) };
}

export const joinKey = ({ container, blob }: BlobAddress): string => `${container}/${blob}`;

/** The one name a path of this engine holds. */
export function nameIn(path: readonly string[]): string {
  const [name, ...rest] = path;
  if (name === undefined || rest.length > 0) {
    throw refusedBeforeSend("An object of Azure Storage is named by one name alone.");
  }
  return name;
}

/** The blob a path names. */
export function blobIn(path: readonly string[]): BlobAddress {
  const address = splitKey(nameIn(path));
  if (address === undefined || address.blob === "") throw refusedBeforeSend("A blob is named as container/blob.");
  return address;
}

/** The first `length` code units of `text`, without half of a character at the end. */
const cut = (text: string, length: number): string => text.slice(0, length).replace(/[\ud800-\udbff]$/, "");

/** The name a blob has as a file: the last part of its own that is not empty, its ending kept where it is too long. */
export function fileNameOf(blob: string): string {
  const name = blob.split("/").findLast((part) => part !== "") ?? blob;
  const most = CONTENT_TEXT_MAX.fileName;
  if (name.length <= most) return name;
  const dot = name.lastIndexOf(".");
  const ending = name.length - dot < most ? name.slice(dot) : "";
  return cut(name, most - ending.length) + ending;
}
