/**
 * What the live script prints, without what names an account: the given values, keys, tokens, addresses of accounts,
 * and every name of a project, an instance, a database, a session or an operation. The script passes on every line of
 * the checks it starts through here, an error nobody caught among them.
 */
function plain(line: string, secrets: readonly string[]): string {
  let shown = line;
  for (const secret of [...secrets].sort((one, other) => other.length - one.length)) {
    if (secret !== "") shown = shown.replaceAll(new RegExp(RegExp.escape(secret), "gi"), "<hidden>");
  }
  return shown
    .replaceAll(/\bprojects\/[^\s"'`,;)]+/gi, "<name>")
    .replaceAll(/[\w.+-]+@[\w.-]+/g, "<account>")
    .replaceAll(/\bya29\.[\w.~+/=-]+/g, "<token>")
    .replaceAll(/\beyJ[\w-]+\.[\w.-]+/g, "<token>")
    .replaceAll(/-----BEGIN[^]*?(?:-----END[A-Z ]*-----|$)/g, "<key>");
}

/** The lines of `output`, each without what names an account. */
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
