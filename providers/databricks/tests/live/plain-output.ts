/**
 * What the live script prints, without what names a workspace or a person: the given secrets, tokens, hosts of
 * Databricks, ids of statements and of warehouses, and addresses of mail. The script passes on every line of the checks
 * it starts through here, an error nobody caught among them, since Databricks' own words name the principal.
 */
function plain(line: string, secrets: readonly string[]): string {
  let shown = line;
  for (const secret of secrets) shown = shown.replaceAll(new RegExp(RegExp.escape(secret), "gi"), "<hidden>");
  return shown
    .replaceAll(/\beyJ[\w-]*(?:\.[\w-]*)*/g, "<token>")
    .replaceAll(/\bdapi[0-9a-f]+(?:-\d+)?/gi, "<token>")
    .replaceAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<mail>")
    .replaceAll(
      /\b(?:[\w-]+\.)+(?:databricks\.(?:com|us|mil)|azuredatabricks\.net|databricks\.azure\.(?:us|cn))/gi,
      "<host>",
    )
    .replaceAll(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "<id>")
    .replaceAll(/\b[0-9a-f]{16}\b/gi, "<id>");
}

/** The lines of `output`, each without what names a workspace or a person. */
export async function* plainLines(
  output: ReadableStream<Uint8Array>,
  secrets: readonly string[],
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of output) {
    const lines = `${rest}${decoder.decode(chunk, { stream: true })}`.split("\n");
    rest = lines.pop() as string;
    for (const line of lines) yield plain(line, secrets);
  }
  if (rest !== "") yield plain(rest, secrets);
}
