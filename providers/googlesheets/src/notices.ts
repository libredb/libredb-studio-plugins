/**
 * What is told of the rows that are shown: counted while they are made, and said in sentences that hold places and
 * numbers alone, never a name or a value of the sheet.
 */
import type { Warning } from "@libredb/provider-sdk/calls";
import { cellName, type Rectangle } from "./a1";
import type { JsonObject } from "./client";
import { rectangleOf } from "./metadata";

/** The most merged areas looked at. */
export const MAX_MERGES = 100_000;

const figure = (count: number): string => count.toLocaleString("en-US");

export class Notices {
  private errors = 0;
  private firstError = "";
  private loading = 0;
  /** The merged areas of the sheet, by their first row; the ones before `nextMerge` were looked at. */
  private merges: readonly Rectangle[] = [];
  private nextMerge = 0;
  private touching = 0;
  private readonly said = new Set<string>();
  private waiting: string[] = [];

  fault(kind: "error" | "loading", row: number, column: number): void {
    if (kind === "loading") this.loading += 1;
    else if ((this.errors += 1) === 1) this.firstError = cellName(row, column);
  }

  /** Takes the merged areas of the sheet. */
  setMerges(merges: readonly JsonObject[]): void {
    if (merges.length > MAX_MERGES) this.say(`Only ${figure(MAX_MERGES)} merged areas were looked at.`);
    const grid = { gridRows: Number.MAX_SAFE_INTEGER, gridColumns: Number.MAX_SAFE_INTEGER };
    this.merges = merges
      .slice(0, MAX_MERGES)
      .flatMap((merge) => rectangleOf(merge, grid) ?? [])
      .sort((one, other) => one.top - other.top);
  }

  /** The rows from `first` on are shown down to `bottom`, which only grows, in `columns` of the sheet. */
  shown(first: number, bottom: number, columns: readonly number[]): void {
    if (this.nextMerge === this.merges.length) return;
    const shown = new Set(columns);
    /** How many of the columns stand before each one, so a merged area is looked at once however wide it is. */
    const before = [0];
    for (let at = 0; at <= Math.max(-1, ...columns); at += 1)
      before.push((before[at] as number) + (shown.has(at) ? 1 : 0));
    const count = (column: number): number => before[Math.min(column, before.length - 1)] as number;
    for (; this.nextMerge < this.merges.length; this.nextMerge += 1) {
      const merge = this.merges[this.nextMerge] as Rectangle;
      if (merge.top >= bottom) return;
      if (merge.bottom > first && count(merge.right) > count(merge.left)) this.touching += 1;
    }
  }

  /** Says a sentence once. */
  say(sentence: string): void {
    if (this.said.has(sentence)) return;
    this.said.add(sentence);
    this.waiting.push(sentence);
  }

  /** What there is to tell since it was last asked for. */
  take(): readonly Warning[] {
    const { errors, firstError, loading, touching, waiting } = this;
    this.errors = this.loading = this.touching = 0;
    this.waiting = [];
    const told = [
      ...(errors === 0
        ? []
        : [
            errors === 1
              ? `1 cell holds an error of a formula: ${firstError}.`
              : `${figure(errors)} cells hold an error of a formula, the first at ${firstError}.`,
          ]),
      ...(loading === 0
        ? []
        : [
            `${loading === 1 ? "1 cell was" : `${figure(loading)} cells were`} still being computed by Google. Run the request again.`,
          ]),
      ...(touching === 0
        ? []
        : [
            touching === 1
              ? "1 merged area touches these rows: the value stands in its first cell."
              : `${figure(touching)} merged areas touch these rows: the value stands in the first cell of each.`,
          ]),
      ...waiting,
    ];
    return told.map((message) => ({ message }));
  }
}
