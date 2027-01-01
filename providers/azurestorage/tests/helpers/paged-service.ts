/**
 * The client's `send` over a table and a container held in memory, which answer as the services do: in order, at most
 * as many as asked for and as the service's own page holds, with a place to go on from, and now and then with nothing
 * but a place.
 */
import type { Send } from "../../src/client";
import { AzureError, CANCELLED } from "../../src/errors";
import type { AzureRequest } from "../../src/requests";

export type Asked = AzureRequest<"entities"> | AzureRequest<"blobs">;

export interface ServiceOptions {
  /** The most items of one answer. */
  readonly most?: number;
  /** Whether the answer to the request of this number, from 0, holds nothing but a place. */
  readonly isEmpty?: (request: number) => boolean;
  /** Runs before the answer, to end a run, pass time or fail. */
  readonly before?: (request: number) => void | Promise<void>;
  /** The place behind the item of this number, where it is to be another than its own. */
  readonly placeOf?: (at: number) => string;
}

export interface PagedService {
  readonly send: Send;
  readonly requests: Asked[];
  /** The time each request was given. */
  readonly within: (number | undefined)[];
}

const escaped = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");

/** `items` are entities, or the names of blobs. */
export function pagedService(
  items: readonly (Readonly<Record<string, unknown>> | string)[],
  { most = 1_000, isEmpty = () => false, before, placeOf }: ServiceOptions = {},
): PagedService {
  const requests: Asked[] = [];
  const within: (number | undefined)[] = [];
  const send: Send = async (asked, withinMs) => {
    if (asked.row !== "entities" && asked.row !== "blobs") throw new Error(`not served: ${asked.row}`);
    const number = requests.push(asked) - 1;
    within.push(withinMs);
    await before?.(number);
    const place = asked.row === "entities" ? asked.next?.partition : asked.marker;
    // A place names its request too, as none of a service comes twice, also where its answer was empty.
    const start = place === undefined ? 0 : Number(place.split("/")[0]);
    const some = isEmpty(number) ? [] : items.slice(start, start + Math.min(asked.count, most));
    const end = start + some.length;
    const next = end < items.length ? (placeOf?.(end) ?? `${end}/${number}`) : undefined;
    const answer = { headers: new Map<string, string>(), headersCut: false, bytes: Buffer.alloc(0), text: "" };
    if (asked.row === "entities") {
      if (next !== undefined) answer.headers.set("x-ms-continuation-nextpartitionkey", next);
      return { ...answer, text: JSON.stringify({ value: some }) };
    }
    const list = some.map((name) => `<Blob><Name>${escaped(String(name))}</Name></Blob>`).join("");
    const marker = next === undefined ? "<NextMarker/>" : `<NextMarker>${next}</NextMarker>`;
    return {
      ...answer,
      bytes: Buffer.from(`<EnumerationResults><Blobs>${list}</Blobs>${marker}</EnumerationResults>`),
    };
  };
  return { send, requests, within };
}

/** What the client throws of a request that was stopped. */
export const cancelled = (): AzureError => new AzureError("cancelled", CANCELLED);

/** `count` entities that hold their number, and `bytes` of text where that is given. */
export const numbered = (count: number, bytes: (at: number) => number = () => 0) =>
  Array.from({ length: count }, (_, at) => ({
    PartitionKey: "p",
    RowKey: String(at).padStart(6, "0"),
    at,
    ...(bytes(at) === 0 ? {} : { text: "x".repeat(bytes(at)) }),
  }));
