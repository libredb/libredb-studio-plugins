/**
 * What the live script prints, without what names an account: the given secrets, keys, ARNs, account numbers and S3
 * addresses. The script passes on every line of the checks it starts through here, an error nobody caught among them,
 * since AWS's own refusals name the account.
 */
function plain(line: string, secrets: readonly string[]): string {
  let shown = line;
  for (const secret of secrets) shown = shown.replaceAll(new RegExp(RegExp.escape(secret), "gi"), "<hidden>");
  return shown
    .replaceAll(/arn:[^\s"'\\]+/gi, "<arn>")
    .replaceAll(/s3[an]?:\/\/[^\s"'\\]+/gi, "<s3>")
    .replaceAll(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "<key>")
    .replaceAll(/(?<!\d|\d\.)\d{12}(?!\d|\.\d)/g, "<account>");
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
