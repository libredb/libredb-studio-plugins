/**
 * What the label sets of many series say together: which labels one of them carries, and which all of them carry with
 * one value. The labels between the two are the ones that tell the series apart (#1085, section 5.3).
 *
 * An empty value reads as a lacking label, as PromQL reads it. A set costs its own labels and the shared ones, which
 * only become fewer, so the sets themselves need not be kept.
 */
import type { PrometheusSeriesLeft } from "./transport";

type Labels = Readonly<Record<string, string>>;

export class LabelSets {
  private readonly names = new Set<string>();
  /** The labels every set so far carries, each with its one value; undefined before the first. */
  private shared: Map<string, string> | undefined;

  add(labels: Labels): void {
    this.join(
      Object.keys(labels).filter((name) => labels[name] !== ""),
      labels,
    );
  }

  /** Adds the sets that were folded already: every name one of them carries, and what they share. */
  join(names: readonly string[], shared: Labels): void {
    for (const name of names) this.names.add(name);
    if (this.shared === undefined) {
      this.shared = new Map(names.filter((name) => Object.hasOwn(shared, name)).map((name) => [name, shared[name]]));
      return;
    }
    for (const [name, value] of this.shared) {
      if (shared[name] !== value) this.shared.delete(name);
    }
  }

  folded(): Pick<PrometheusSeriesLeft, "labelNames" | "sharedLabels"> {
    return { labelNames: [...this.names], sharedLabels: Object.fromEntries(this.shared ?? []) };
  }

  /** The names of the labels that tell the sets apart, in the order they came. */
  distinguishing(): string[] {
    return [...this.names].filter((name) => this.shared?.has(name) !== true);
  }
}
