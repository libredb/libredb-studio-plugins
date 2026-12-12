/**
 * The control characters Studio's logger drops from a value it writes, copied from libredb-studio's
 * src/lib/logged-text.ts at 5422b92b1: a log line shows a text without them, so a word one of them splits reads whole
 * there. Each provider's server-text module keeps its own copy of the same set.
 */
const DROPPED_CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f]/g;

/** The text with every control character the logger drops removed, and every other character kept in order. */
export function withoutDroppedControls(value: string): string {
  return value.replace(DROPPED_CONTROLS, "");
}
