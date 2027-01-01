/** What the gate takes and refuses, on both kinds of connection, and that its time grows with the text alone. */
import { describe, expect, test } from "bun:test";
import path from "node:path";
import { SparqlError } from "../../src/errors";
import { readQuery } from "../../src/gate";
import { ORDINARY_ALONE, REFUSED, TAKEN } from "../helpers/gate-corpus";

function refusal(text: string, readOnly: boolean): string {
  try {
    readQuery(text, readOnly);
  } catch (error) {
    if (!(error instanceof SparqlError)) throw error;
    expect(error.kind).toBe("refused-before-send");
    expect(error.message).toEndWith(" Nothing was sent.");
    return error.message;
  }
  throw new Error(`nothing was refused in ${JSON.stringify(text)}`);
}

describe("a text", () => {
  test.each(TAKEN)("%j is taken on both, unchanged", (text) => {
    for (const readOnly of [false, true]) expect(readQuery(text, readOnly).text).toBe(text);
  });

  test.each(ORDINARY_ALONE)("%j is taken on an ordinary connection alone", (text, said) => {
    expect(readQuery(text, false).text).toBe(text);
    expect(refusal(text, true)).toStartWith("A read-only connection ");
    expect(refusal(text, true)).toContain(said);
  });

  test.each(REFUSED)("%j is refused on both", (text, said) => {
    for (const readOnly of [false, true]) expect(refusal(text, readOnly)).toStartWith(said);
  });

  test("is taken by its form, whatever stands in front of it", () => {
    const front = `# x\nBASE <http://example.org/> ${"PREFIX a: <http://example.org/> ".repeat(200)}`;
    for (const form of ["SELECT", "ASK", "CONSTRUCT", "DESCRIBE"] as const) {
      expect(readQuery(`${front}${form.toLowerCase()} * { }`, true).form).toBe(form);
    }
  });

  test("of 1 MiB is taken, and a larger one is not", () => {
    const text = (bytes: number) => `ASK { } #${"\u00e9".repeat((bytes - 10) / 2)}x`;
    expect(readQuery(text(1_048_576), false).form).toBe("ASK");
    expect(refusal(`${text(1_048_576)}x`, false)).toStartWith("The text is larger than 1 MiB, the most one run takes.");
  });

  test("is quoted in a sentence by one token of at most 80 characters, drawn in full", () => {
    expect(refusal(`ASK { FILTER(bif:${"a".repeat(500)}(1)) }`, false).length).toBeLessThan(400);
    expect(refusal(`ASK { ${"X".repeat(500)} }`, false)).toStartWith(`${"X".repeat(80)}... is no word`);
    expect(refusal("PREFIX service\u200d: <http://example.org/> ASK { }", false)).toContain("service\\u200d:");
  });
});

test("the time grows with the length of the text and not with its square, under both runtimes", async () => {
  const program = path.join(import.meta.dir, "..", "helpers", "gate-time.ts");
  const node = Bun.which("node");
  if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
  const entry = path.join(import.meta.dir, "..", "..", "src", "gate.ts");
  const built = await Bun.build({ entrypoints: [entry], target: "node", format: "esm" });
  const module = `data:text/javascript;base64,${Buffer.from(await (built.outputs[0] as Blob).text()).toString("base64")}`;
  const runs = [process.execPath, node].map(async (runtime) => {
    const child = Bun.spawn([runtime, ...(runtime === node ? ["--max-old-space-size=256"] : []), program], {
      stdin: new Blob([module]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    const [out, error, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, error }).toEqual({ code: 0, error: "" });
    return JSON.parse(out) as { readonly slowest: number; readonly sign: string; readonly texts: number };
  });
  for (const { slowest, sign, texts } of await Promise.all(runs)) {
    expect(texts).toBeGreaterThan(25);
    expect({ sign, slow: slowest > 10_000 }).toEqual({ sign, slow: false });
  }
}, 120_000);
