/**
 * The wide grid of a matrix, counted one series at a time (#1085, section 5.4): a row for each distinct instant of its
 * series and a column for each series, so its cells are the one times the other, filled or null.
 *
 * Both the reader of an answer and the shaper count with it, the one while the series come, so that the values of the
 * first series past the budget are never kept, and the other over the series it is handed. The count goes on over the
 * series that do not fit, since the notice names all the cells there would have been.
 */
import type { PrometheusGrid } from "./transport";

/** Up to how many instants wait to be put among the others, where fewer are known: sorting a few of them often costs time. */
const MOST_WAITING = 65_536;

/**
 * The engine's integer milliseconds back out of its float seconds. Rounded, not truncated: they do
 * not always multiply back exactly (1073749647.001 * 1000 is 1073749647000.9999), and Date
 * truncates.
 */
export function sampleMillis(seconds: number): number {
  return Math.round(seconds * 1000);
}

/** Distinct instants, 8 bytes each: a `Set` of a million numbers takes six times that. */
class Instants {
  /** The distinct ones in their order, and those that came since. */
  private known = new Float64Array(0);
  private waiting: Float64Array[] = [];
  private waitingCount = 0;

  add(instants: Float64Array): void {
    // As the series of one step have them: those of the ones before.
    if (instants.every((instant, at) => instant === this.known[at])) return;
    this.waiting.push(instants);
    this.waitingCount += instants.length;
    // Only once they are as many as the known ones, so each is sorted a few times however many series there are.
    if (this.waitingCount > Math.max(this.known.length, MOST_WAITING)) this.settle();
  }

  get count(): number {
    this.settle();
    return this.known.length;
  }

  private settle(): void {
    if (this.waitingCount === 0) return;
    const all = new Float64Array(this.known.length + this.waitingCount);
    all.set(this.known);
    let filled = this.known.length;
    for (const instants of this.waiting) {
      all.set(instants, filled);
      filled += instants.length;
    }
    this.waiting = [];
    this.waitingCount = 0;
    all.sort();
    let distinct = 0;
    for (let at = 0; at < all.length; at += 1) {
      if (distinct > 0 && all[at] === all[distinct - 1]) continue;
      all[distinct] = all[at];
      distinct += 1;
    }
    this.known = distinct === all.length ? all : all.slice(0, distinct);
  }
}

export class GridCount {
  private readonly instants = new Instants();
  private seen = 0;
  /** How many of the first series fit, their cells, and whether every one so far did. */
  private fitting = 0;
  private cells = 0;
  private fits = true;

  constructor(private readonly budget: number) {}

  /**
   * Counts the next series by the instants of its points, in the engine's milliseconds, and answers whether it still
   * fits. After the first that does not none does, even a smaller one, so what fits is always the first series.
   */
  add(instants: Float64Array): boolean {
    this.seen += 1;
    this.instants.add(instants);
    if (!this.fits) return false;
    // Exact at every series only while they fit: then the budget holds the instants and what sorting them costs.
    const cells = this.instants.count * this.seen;
    if (cells > this.budget) {
      this.fits = false;
      return false;
    }
    this.fitting = this.seen;
    this.cells = cells;
    return true;
  }

  grid(): PrometheusGrid {
    return { series: this.fitting, cells: this.cells, allCells: this.instants.count * this.seen };
  }
}
