/** What many label sets say together (`label-sets.ts`), added one by one and from a set that was folded before. */
import { describe, expect, test } from "bun:test";
import { LabelSets } from "../../src/label-sets";

function setsOf(...sets: readonly Readonly<Record<string, string>>[]): LabelSets {
  const labels = new LabelSets();
  for (const set of sets) labels.add(set);
  return labels;
}

describe("LabelSets", () => {
  test("tells the labels that all carry with one value from those that set them apart", () => {
    const labels = setsOf({ job: "node", host: "a" }, { job: "node", host: "b", zone: "1" });

    expect(labels.distinguishing()).toEqual(["host", "zone"]);
    expect(labels.folded()).toEqual({ labelNames: ["job", "host", "zone"], sharedLabels: { job: "node" } });
  });

  test("reads an empty value as a label that is not there", () => {
    expect(setsOf({ job: "node", host: "" }, { job: "node" }).distinguishing()).toEqual([]);
    expect(setsOf({ job: "node" }, { job: "" }).distinguishing()).toEqual(["job"]);
  });

  test("a label named as a member of every object is a label like another", () => {
    const named = { ["__proto__"]: "a", constructor: "b" };

    expect(setsOf(named, {}).distinguishing()).toEqual(["__proto__", "constructor"]);
    expect(setsOf(named, named).distinguishing()).toEqual([]);
  });

  test("sets that were folded before count as they did one by one", () => {
    const [first, second, third] = [
      { job: "node", host: "a" },
      { job: "node", host: "b" },
      { job: "node", zone: "1" },
    ];
    const { labelNames, sharedLabels } = setsOf(second, third).folded();

    const behind = setsOf(first);
    behind.join(labelNames, sharedLabels);
    const before = new LabelSets();
    before.join(labelNames, sharedLabels);
    before.add(first);

    expect(behind.folded()).toEqual(setsOf(first, second, third).folded());
    expect(before.distinguishing().toSorted()).toEqual(setsOf(first, second, third).distinguishing().toSorted());
    expect(new LabelSets().folded()).toEqual({ labelNames: [], sharedLabels: {} });
  });
});
