/**
 * What the live script prints, without what names an org or a person: the given secrets, tokens, hosts of
 * Salesforce, ids of records, and addresses of mail. The script passes on every line of the checks it starts through
 * here, an error nobody caught among them.
 */
function plain(line: string, secrets: readonly string[]): string {
  let shown = line;
  for (const secret of secrets) shown = shown.replaceAll(new RegExp(RegExp.escape(secret), "gi"), "<hidden>");
  return shown
    .replaceAll(/\b00D[A-Za-z0-9]{12,15}![\x21-\x7e]+/g, "<token>")
    .replaceAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<mail>")
    .replaceAll(/\b(?:[\w-]+\.)+(?:salesforce|force|salesforce-setup|salesforce-sites|documentforce)\.com/gi, "<host>")
    .replaceAll(/\b(?=[A-Za-z]*\d)[A-Za-z0-9]{15}(?:[A-Z0-5]{3})?\b/g, "<id>");
}

/** The lines of `output`, each without what names an org or a person. */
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
