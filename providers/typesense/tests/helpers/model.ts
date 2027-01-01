/**
 * A collection as the server reads it: documents in the order of a key and then of their age, curated rows at places of
 * their own, and windows of the hits that are right at the moment they are asked for.
 */
import type { Found } from "../../src/search";
import type { Ask } from "../../src/follow";

export interface Entry {
  readonly id: string;
  key: number;
  /** What the document holds that a reader sees. */
  text: string;
  /** Grows with each document that is added. */
  age: number;
}

/** A number generator that answers the same numbers for the same seed. */
export function seeded(seed: number): (below: number) => number {
  let state = seed >>> 0;
  return (below) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * below);
  };
}

export type Order = "newest" | "oldest" | "up" | "down";

const ORDERS: Readonly<Record<Order, (left: Entry, right: Entry) => number>> = {
  newest: (left, right) => right.age - left.age,
  oldest: (left, right) => left.age - right.age,
  up: (left, right) => left.key - right.key || right.age - left.age,
  down: (left, right) => right.key - left.key || right.age - left.age,
};

export class Model {
  readonly entries = new Map<string, Entry>();
  /** The ids at fixed places. */
  readonly pinned = new Map<number, string>();
  #age = 0;
  requests = 0;
  /** The windows of each request. */
  readonly asked: (readonly (readonly [number, number])[])[] = [];
  /** Called between two searches of one request and after each request. */
  between: () => void = () => undefined;
  cut: (offset: number) => boolean = () => false;
  /** The most hits it gives at all. */
  most = Number.POSITIVE_INFINITY;

  constructor(readonly order: Order) {}

  add(id: string, key: number, text: string): void {
    this.entries.set(id, { id, key, text, age: this.#age });
    this.#age += 1;
  }

  /** The hits as they are now. */
  hits(): readonly { readonly entry: Entry; readonly curated: boolean }[] {
    const pinned = new Set(this.pinned.values());
    const free = [...this.entries.values()].filter(({ id }) => !pinned.has(id)).sort(ORDERS[this.order]);
    const hits = free.map((entry) => ({ entry, curated: false }));
    for (const [place, id] of [...this.pinned].sort(([left], [right]) => left - right)) {
      const entry = this.entries.get(id);
      if (entry !== undefined) hits.splice(place, 0, { entry, curated: true });
    }
    return hits;
  }

  readonly ask: Ask = async (windows) => {
    this.requests += 1;
    if (this.requests > 5_000) throw new Error("The reader asks without an end");
    this.asked.push(windows.map(({ offset, limit }) => [offset, limit]));
    const found = windows.map(({ offset, limit }, nth): Found => {
      if (nth > 0) this.between();
      const hits = this.hits();
      return {
        hits: hits.slice(offset, Math.min(offset + limit, this.most)).map(({ entry, curated }) => {
          const document = { id: entry.id, text: entry.text };
          return { document, curated, said: { document } };
        }),
        found: hits.length,
        cut: this.cut(offset),
        body: {},
      };
    });
    this.between();
    return { found, weight: 1 };
  };
}
