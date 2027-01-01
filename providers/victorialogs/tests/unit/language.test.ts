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
    expect(coloured("# since=6h direction=forward")[0]).toEqual([
      "comment:#",
      "keyword:since",
      "operator:=",
      "number:6h",
      "keyword:direction",
      "operator:=",
      "keyword:forward",
    ]);
    expect(coloured('{app="shop"} # since=6h')[0]).toContain("comment:# since=6h");
  });

  test("follow a query over lines, its raw texts and its comments", () => {
    const lines = coloured('{app="shop"} error:~"p.*" !x `a\nb` | stats by (_time:5m) count() # all');
    expect(lines[0]).toEqual([
      "identifier:app",
      "operator:=",
      'string:"shop"',
      "identifier:error",
      "operator::",
      "operator:~",
      'string:"p.*"',
      "operator:!",
      "identifier:x",
      "string:`",
      "string:a",
    ]);
    expect(lines[1]).toEqual(
      expect.arrayContaining(["keyword:stats", "keyword:by", "identifier:_time", "number:5m", "function:count"]),
    );
    expect(lines[1]?.at(-1)).toBe("comment:# all");
  });
});

describe("the completion", () => {
  const completions = compileCompletions(completionData, tokenizerData);
  const offered = (text: string): string[] => {
    const { items } = completionItemsAt(completions, text, text.length, []) as { items: readonly { label: string }[] };
    return items.map(({ label }) => label);
  };

  test("offers in the first line the names the package reads, and no other", () => {
    const names = new Set(offered("# s").map((label) => label.slice(0, label.indexOf("="))));
    expect([...names].sort()).toEqual([...RANGE_NAMES].sort());
  });

  test("offers the pipes, filters and functions in a query", () => {
    expect(offered('{app="a"} | st')).toContain("stats");
    expect(offered("su")).toContain("sum");
    expect(offered("a:ipv")).toContain("ipv4_range");
  });
});
