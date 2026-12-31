/**
 * Which series of a vector or a matrix are kept while an answer is read, and what is kept of the others (#1085, section
 * 5.4): a result shows whole series in engine order, up to the first that does not fit it, so the values of that one
 * and of all after it need not be kept. What the notices and the column names need of these is folded as they come.
 *
 * It decides nothing the shaper would decide otherwise: a series is let go only for the bounds the shaper cuts at, the
 * most series, the grid's cells and the bytes of a result, and `results.ts` finds the same series missing.
 */
import { GridCount } from "./grid";
import { LabelSets } from "./label-sets";
import type { PrometheusQueryOptions, PrometheusSeries, PrometheusSeriesLeft } from "./transport";

/** One series as it was read: what a matrix is counted by beside it. */
export interface ReadSeries extends PrometheusSeries {
  /** Its points, also where their values were left out. */
  readonly points: number;
  /** The instants of its points, in the engine's milliseconds. */
  readonly instants: Float64Array;
  /** The bytes its histogram points take in a result past the nulls they replace. */
  readonly histogramBytes: number;
}

type Bounds = Pick<PrometheusQueryOptions, "seriesLimit" | "shows">;

export class KeptSeries {
  private readonly series: PrometheusSeries[] = [];
  private readonly grid: GridCount | undefined;
  private histogramBytes = 0;
  /** Of the series that are not kept. */
  private count = 0;
  private points = 0;
  private readonly labels = new LabelSets();

  constructor(private readonly bounds: Bounds) {
    this.grid = bounds.shows === undefined ? undefined : new GridCount(bounds.shows.cells);
  }

  add({ labels, samples, histograms, points, instants, histogramBytes }: ReadSeries): void {
    if (this.series.length + this.count < this.bounds.seriesLimit && this.fits(instants, histogramBytes)) {
      this.series.push({ labels, samples, histograms });
      return;
    }
    this.count += 1;
    this.points += points;
    this.labels.add(labels);
  }

  /**
   * Whether the next of the most series shown is kept. After the first that does not fit none is: the grid says so of
   * itself, and the bytes only grow.
   */
  private fits(instants: Float64Array, histogramBytes: number): boolean {
    if (this.bounds.shows === undefined) return true;
    // Counted for every one of them, since the notice names the cells of those that do not fit too.
    const fitsGrid = this.grid?.add(instants) === true;
    this.histogramBytes += histogramBytes;
    return fitsGrid && this.histogramBytes <= this.bounds.shows.histogramBytes;
  }

  /** The series kept, and what is said of the others where there are any. */
  read(): { readonly series: readonly PrometheusSeries[]; readonly left?: PrometheusSeriesLeft } {
    if (this.count === 0) return { series: this.series };
    const { count, points } = this;
    const grid = this.grid?.grid();
    return {
      series: this.series,
      left: { count, points, ...this.labels.folded(), ...(grid === undefined ? {} : { grid }) },
    };
  }
}
