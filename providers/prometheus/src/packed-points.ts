/**
 * The points of one series, packed: a query keeps up to a quarter of a million samples and 16 MiB of histogram points
 * until its answer ended, and ten people's queries stand in the one process every user shares. Each point is made as
 * it is read.
 *
 * A sample takes 8 bytes for its time and 4 beside the characters of its value, where an object takes about 90, and its
 * value stays the engine's text, as the seam asks. A histogram point stays the JSON it is shown as, outside the
 * runtime's heap: its buckets take several times that as objects.
 */
import type { PrometheusHistogramPoint, PrometheusPoints, PrometheusSample } from "./transport";

/** The points that came together: each one's time, and where its text ends in the texts of all. */
interface Packed<Texts> {
  readonly times: Float64Array;
  readonly ends: Uint32Array;
  readonly texts: Texts;
}

abstract class PackedPoints<Point extends { readonly at: number }, Texts> implements PrometheusPoints<Point> {
  private readonly parts: Packed<Texts>[] = [];
  length = 0;

  protected abstract point(at: number, texts: Texts, from: number, end: number): Point;

  /** Packs `points`, of which each has its text in `lengths` characters or bytes of `texts`, behind the ones before. */
  protected pack(points: readonly Point[], lengths: (point: Point, index: number) => number, texts: Texts): void {
    const times = new Float64Array(points.length);
    const ends = new Uint32Array(points.length);
    let end = 0;
    for (const [index, point] of points.entries()) {
      end += lengths(point, index);
      times[index] = point.at;
      ends[index] = end;
    }
    this.parts.push({ times, ends, texts });
    this.length += points.length;
  }

  *[Symbol.iterator](): Iterator<Point> {
    for (const { times, ends, texts } of this.parts) {
      let from = 0;
      for (const [index, at] of times.entries()) {
        const end = ends[index];
        yield this.point(at, texts, from, end);
        from = end;
      }
    }
  }
}

export class PackedSamples extends PackedPoints<PrometheusSample, string> {
  add(samples: readonly PrometheusSample[]): void {
    this.pack(samples, ({ value }) => value.length, samples.map(({ value }) => value).join(""));
  }

  protected point(at: number, texts: string, from: number, end: number): PrometheusSample {
    return { at, value: texts.slice(from, end) };
  }
}

export class PackedHistograms extends PackedPoints<PrometheusHistogramPoint, Buffer> {
  /** Packs `points`, whose histograms were written as JSON already. */
  add(points: readonly PrometheusHistogramPoint[], written: readonly Buffer[]): void {
    this.pack(points, (_point, index) => written[index].length, Buffer.concat(written));
  }

  protected point(at: number, texts: Buffer, from: number, end: number): PrometheusHistogramPoint {
    return { at, histogram: JSON.parse(texts.toString("utf8", from, end)) as PrometheusHistogramPoint["histogram"] };
  }
}
