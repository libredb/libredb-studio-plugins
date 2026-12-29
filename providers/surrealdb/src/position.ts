/** Where an error is in the text the user typed, from the line and the column the server names in what it was sent. */

/**
 * The place of `line` and `column` in `text`, from 1, or nothing where the text has none there. The server counts both
 * from 1 and a column in characters, of which some are two places of a JavaScript text.
 */
export function positionOf(text: string, line: number, column: number): number | undefined {
  let start = 0;
  for (let each = 1; each < line; each += 1) {
    start = text.indexOf("\n", start) + 1;
    if (start === 0) return undefined;
  }
  if (line < 1 || column < 1) return undefined;
  let at = start;
  for (let each = 1; each < column; each += 1) {
    if (at >= text.length || text[at] === "\n") return undefined;
    at += (text.codePointAt(at) as number) > 0xffff ? 2 : 1;
  }
  return at + 1;
}
