/** The editor's colours and completion, as the SDK reads them, and that they know the first line's own names. */
import { describe, expect, test } from "bun:test";
import { compileCompletions, completionItemsAt } from "@libredb/provider-sdk/completion";
import {
  compileTokenizer,
  INITIAL_TOKENIZER_STATE,
  tokenizerRefusals,
  traceEditorLine,
} from "@libredb/provider-sdk/tokenizer";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { FUNCTIONS } from "../../src/figures";
import { RANGE_NAMES } from "../../src/range-line";

const { tokenizerData, completionData } = manifest.engines[0]!.editor.language as never as {
  tokenizerData: Parameters<typeof compileTokenizer>[0];
  completionData: Parameters<typeof compileCompletions>[0];
};
const tokenizer = compileTokenizer(tokenizerData);

/** The colours of each line of a text, without its plain parts. */
function coloured(text: string): string[][] {
  let state = INITIAL_TOKENIZER_STATE;
  return text.split("\n").map((line) => {
    const traced = traceEditorLine(tokenizer, line, state);
    state = traced.state;
    return (traced.matches ?? [])
      .filter(({ token }) => token !== "plain")
      .map(({ token, start, end }) => `${token}:${line.slice(start, end)}`);
  });
}

describe("the colours", () => {
  test("are data the tokenizer takes", () => {
    expect(tokenizerRefusals(tokenizerData)).toEqual([]);
  });

  test("show the first line's names apart from a comment", () => {
    expect(coloured("# since=6h direction=forward metrics=avg:took_ms\nlevel:3")).toEqual([
      [
        "comment:#",
        "keyword:since",
        "operator:=",
        "number:6h",
        "keyword:direction",
        "operator:=",
        "keyword:forward",
        "keyword:metrics",
        "operator:=",
        "function:avg",
        "operator::",
        "comment:took_ms",
      ],
      ["function:level:", "number:3"],
    ]);
  });

  test("follow a query, its fields, its texts and its operators", () => {
    expect(coloured('source:app0 AND NOT (level:[3 TO 5] OR "a \\" b") && /ab+/')[0]).toEqual([
      "function:source:",
      "identifier:app0",
      "keyword:AND",
      "keyword:NOT",
      "function:level:",
      "number:3",
      "keyword:TO",
      "number:5",
      "keyword:OR",
      'string:"a \\" b"',
      "operator:&&",
      "string:/ab+/",
    ]);
  });
});

describe("the completion", () => {
  const completions = compileCompletions(completionData, tokenizerData);
  const offered = (text: string): string[] => {
    const { items } = completionItemsAt(completions, text, text.length, []) as { items: readonly { label: string }[] };
    return items.map(({ label }) => label);
  };

  test("offers in the first line the names the package reads, and no other", () => {
    const names = new Set(offered("# s").flatMap((label) => (label.includes("=") ? [label.split("=")[0]] : [])));
    expect([...names].sort()).toEqual([...RANGE_NAMES].sort());
    expect(offered("# s").filter((label) => !label.includes("="))).toEqual([...FUNCTIONS]);
  });

  test("offers Graylog's own fields and the operators in a query", () => {
    expect(offered("sou")).toContain("source:");
    expect(offered("level:3 A")).toContain("AND");
  });
});
