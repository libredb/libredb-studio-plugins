/** The editor's colours and completion, as the SDK reads them, and that they know the words the package reads. */
import { describe, expect, test } from "bun:test";
import { compileCompletions, completionItemsAt } from "@libredb/provider-sdk/completion";
import {
  compileTokenizer,
  INITIAL_TOKENIZER_STATE,
  tokenizerRefusals,
  traceEditorLine,
} from "@libredb/provider-sdk/tokenizer";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { PRODUCTS } from "../../src/product";

describe.each(["artemis", "activemq"] as const)("%s", (id) => {
  const engine = manifest.engines.find((each) => each.id === id) as (typeof manifest.engines)[number];
  const { tokenizerData, completionData } = engine.editor.language as never as {
    tokenizerData: Parameters<typeof compileTokenizer>[0];
    completionData: Parameters<typeof compileCompletions>[0];
  };
  const tokenizer = compileTokenizer(tokenizerData);

  /** The colours of each line of a text, without its plain parts. */
  const coloured = (text: string): string[][] => {
    let state = INITIAL_TOKENIZER_STATE;
    return text.split("\n").map((line) => {
      const traced = traceEditorLine(tokenizer, line, state);
      state = traced.state;
      return (traced.matches ?? [])
        .filter(({ token }) => token !== "plain")
        .map(({ token, start, end }) => `${token}:${line.slice(start, end)}`);
    });
  };

  test("the colours are data the tokenizer takes", () => {
    expect(tokenizerRefusals(tokenizerData)).toEqual([]);
  });

  test("a comment stands above a command alone, and a queue may be called like an option", () => {
    expect(coloured('# the newest\nbrowse "a b" limit 20\nwhere n = 1')).toEqual([
      ["comment:# the newest"],
      ["keyword:browse", 'string:"a b"', "keyword:limit", "number:20"],
      ["keyword:where", "identifier:n", "operator:=", "number:1"],
    ]);
    expect(coloured("browse limit limit 3")[0]).toEqual([
      "keyword:browse",
      "identifier:limit",
      "keyword:limit",
      "number:3",
    ]);
  });

  test("a filter has its words, its texts and the headers of the product", () => {
    const header = id === "artemis" ? "AMQPriority" : "JMSPriority";
    expect(coloured(`browse a where ${header} >= 4 and name LIKE 'it''s%' OR x IS NOT NULL`)[0]).toEqual([
      ...[
        "keyword:browse",
        "identifier:a",
        "keyword:where",
        `function:${header}`,
        "operator:>=",
        "number:4",
        "keyword:and",
      ],
      ...[
        "identifier:name",
        "keyword:LIKE",
        "string:'it''s%'",
        "keyword:OR",
        "identifier:x",
        "keyword:IS",
        "keyword:NOT",
      ],
      "keyword:NULL",
    ]);
  });

  const completions = compileCompletions(completionData, tokenizerData);
  const offered = (text: string): string[] => {
    const { items } = completionItemsAt(completions, text, text.length, []) as { items: readonly { label: string }[] };
    return items.map(({ label }) => label);
  };

  test("the commands are offered first, all of the product's and no other", () => {
    expect(new Set(offered("b"))).toEqual(new Set(PRODUCTS[id].commands));
  });

  test("behind a queue come the options, and in a filter the headers and the words", () => {
    expect(offered("browse orders l")).toEqual(["limit", "where"]);
    expect(offered("browse orders where n = 1 A")).toEqual(expect.arrayContaining(["AND", "LIKE", "JMSType"]));
  });
});
