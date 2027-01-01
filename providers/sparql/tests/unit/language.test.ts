/** The editor's colours and completion, as the SDK reads them, and that the gate knows each word they offer. */
import { describe, expect, test } from "bun:test";
import { compileCompletions, completionItemsAt } from "@libredb/provider-sdk/completion";
import {
  compileTokenizer,
  INITIAL_TOKENIZER_STATE,
  tokenizerRefusals,
  traceEditorLine,
} from "@libredb/provider-sdk/tokenizer";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { readQuery } from "../../src/gate";

const { language } = manifest.engines[0]!.editor;
const { tokenizerData, completionData } = language as never as {
  tokenizerData: Parameters<typeof compileTokenizer>[0];
  completionData: Parameters<typeof compileCompletions>[0];
};
const tokenizer = compileTokenizer(tokenizerData);

/** The colours of each line of a text, without its plain parts and blanks. */
function coloured(text: string): string[][] {
  let state = INITIAL_TOKENIZER_STATE;
  return text.split("\n").map((line) => {
    const traced = traceEditorLine(tokenizer, line, state);
    state = traced.state;
    return (traced.matches ?? [])
      .filter(({ token, start, end }) => token !== "plain" && line.slice(start, end).trim() !== "")
      .map(({ token, start, end }) => `${token}:${line.slice(start, end)}`);
  });
}

test("the language has an id the editor does not ship", () => {
  // Monaco registers its own `sparql`, and Studio registers a package's colours only for an id that is not there yet.
  const ownOfMonaco = ["sparql", "sql", "json", "graphql", "cypher"];
  expect(ownOfMonaco).not.toContain(language.monacoId);
});

describe("the colours", () => {
  test("are data the tokenizer takes", () => {
    expect(tokenizerRefusals(tokenizerData)).toEqual([]);
  });

  test("follow a query", () => {
    const [comment, prefix, query] = coloured(
      '# all\nprefix foaf: <http://xmlns.com/foaf/0.1/>\nSELECT (COUNT(*) AS ?c) { ?s a foaf:select ; foaf:n "x"@en--ltr, 1.5e3, _:b1 . filter(?n<3) } # end',
    );
    expect(comment).toEqual(["comment:# all"]);
    expect(prefix).toEqual(["keyword:prefix", "string:<http://xmlns.com/foaf/0.1/>"]);
    expect(query).toEqual([
      ...[
        "keyword:SELECT",
        "function:COUNT",
        "operator:*",
        "keyword:AS",
        "identifier:?c",
        "identifier:?s",
        "keyword:a",
      ],
      ...['string:"x"', "operator:@en--ltr", "number:1.5e3", "identifier:_:b1", "keyword:filter", "identifier:?n"],
      ...["operator:<", "number:3", "comment:# end"],
    ]);
  });

  test("follow a string over its lines", () => {
    const lines = coloured('"""a\n# "b" \\""" c""" . ?x');
    expect(lines[0]?.every((each) => each.startsWith("string:"))).toBeTrue();
    expect(lines[1]?.slice(0, -1).every((each) => each.startsWith("string:"))).toBeTrue();
    expect(lines[1]?.at(-1)).toBe("identifier:?x");
  });
});

describe("the completion", () => {
  const completions = compileCompletions(completionData, tokenizerData);
  const offered = (text: string): string[] => {
    const { items } = completionItemsAt(completions, text, text.length, []) as { items: readonly { label: string }[] };
    return items.map(({ label }) => label);
  };

  test("offers words, functions and prefixes", () => {
    const labels = offered("SEL");
    for (const label of ["SELECT", "GROUP BY", "COUNT", "PREFIX foaf: <http://xmlns.com/foaf/0.1/>"]) {
      expect(labels).toContain(label);
    }
  });

  test("offers nothing the gate refuses", () => {
    for (const label of offered("SEL")) {
      const text = /^(?:PREFIX|BASE)/.test(label)
        ? `${label === label.split(" ")[0] ? "" : label} ASK { }`
        : `ASK { ${label === "SERVICE" ? "" : label} }`;
      expect(readQuery(text, true).form).toBe("ASK");
    }
  });
});
