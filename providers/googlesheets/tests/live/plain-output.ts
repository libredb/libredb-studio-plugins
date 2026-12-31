/**
 * What the live script prints, without what names a spreadsheet or an account. Every line of the checks it starts goes
 * through here, an error nobody caught among them.
 */
function plain(line: string, secrets: readonly string[]): string {
  let shown = line;
  for (const secret of secrets) shown = shown.replaceAll(new RegExp(RegExp.escape(secret), "gi"), "<hidden>");
  return shown
    .replaceAll(/\bya29\.[\w.-]+/g, "<token>")
    .replaceAll(/\beyJ[\w-]*(?:\.[\w-]*)*/g, "<token>")
    .replaceAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<mail>")
    .replaceAll(/\/spreadsheets\/(?:u\/\d+\/)?d\/[\w-]+/g, "/spreadsheets/d/<id>")
    .replaceAll(/\b(project[s]?[ :/#]*)\d{4,}/gi, "$1<number>");
}

/** The lines of `output`, each without what names a spreadsheet or an account. */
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
