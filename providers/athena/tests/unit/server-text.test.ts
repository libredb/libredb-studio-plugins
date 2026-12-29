/** A server's text is read up to 65,536 characters; a longer one is left out whole. */
import { describe, expect, test } from "bun:test";
import { secretForms, serverText } from "../../src/server-text";

describe("a server's text", () => {
  test("longer than 65,536 characters is left out before it is read, and one of that length is read", () => {
    const forms = secretForms(["s3cret/Pa ss"]);
    const longest = "s3cret/Pa ss".padEnd(65_536, "x");
    expect(serverText(longest, forms)).toContain("withheld");
    expect(serverText(`${longest}x`, forms)).toBe(
      "(the server's text was left out because it is longer than 65,536 characters)",
    );
  });

  test("as long as the largest answer is left out in a process with a heap of 256 MB", async () => {
    const node = Bun.which("node");
    if (node === null) throw new Error("node is not on PATH: Studio runs the package under Node.js");
    const module = new URL("../../src/server-text.ts", import.meta.url).href;
    const program = `
      const { serverText } = await import(${JSON.stringify(module)});
      process.stdout.write(serverText("\\\\".repeat(8 * 1024 * 1024), ["a form"]));
    `;
    const child = Bun.spawn([node, "--max-old-space-size=256", "--input-type=module", "-e", program], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect({ stdout, exitCode }).toEqual({
      stdout: "(the server's text was left out because it is longer than 65,536 characters)",
      exitCode: 0,
    });
  }, 40_000);
});
