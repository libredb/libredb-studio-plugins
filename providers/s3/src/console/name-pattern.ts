/**
 * The names `find` matches: `*` stands for any text, `?` for one character, and every other character for itself.
 *
 * Pure. No brackets, braces or escapes: a key may hold any of those characters, and a pattern that read them would
 * need a way to quote them. A match reads the key once and never goes back in it: one bit stands for each place in the
 * pattern, and a character moves every place reached so far at once, 32 places a step. So no pattern is slow, and a
 * page of keys is matched without holding up the process.
 */

/** The name a key ends in: what follows its last slash, or for a key that ends in one, its last folder and the slash. */
export function objectName(key: string): string {
  return key.slice(key.lastIndexOf("/", key.length - 2) + 1);
}

/** Whether a text is one of the texts `pattern` stands for, both read by code point, with case kept apart. */
function matcher(pattern: string): (text: string) => boolean {
  const characters = Array.from(pattern).filter((character) => character !== "*");
  const words = (characters.length >> 5) + 1;
  const places = (): Int32Array => new Int32Array(words);
  const add = (set: Int32Array, place: number): void => {
    set[place >> 5] |= 1 << (place & 31);
  };
  /** The places a `*` stands at, which any character keeps, and those a `?` stands at, which any character passes. */
  const kept = places();
  const passedByAny = places();
  const passedBy = new Map<string, Int32Array>();
  let place = 0;
  for (const character of pattern) {
    if (character === "*") add(kept, place);
    else {
      if (character === "?") add(passedByAny, place);
      else {
        const passed = passedBy.get(character) ?? places();
        add(passed, place);
        passedBy.set(character, passed);
      }
      place += 1;
    }
  }
  for (const passed of passedBy.values()) for (let word = 0; word < words; word++) passed[word] |= passedByAny[word];
  return (text) => {
    const reached = places();
    reached[0] = 1;
    for (const character of text) {
      const passed = passedBy.get(character) ?? passedByAny;
      let carry = 0;
      let any = 0;
      for (let word = 0; word < words; word++) {
        const moved = reached[word] & passed[word];
        reached[word] = (moved << 1) | carry | (reached[word] & kept[word]);
        carry = moved >>> 31;
        any |= reached[word];
      }
      if (any === 0) return false;
    }
    return (reached[place >> 5] & (1 << (place & 31))) !== 0;
  };
}

/** Whether a key matches: a pattern that holds a slash is held to the whole key, any other to the key's name. */
export function nameMatcher(pattern: string): (key: string) => boolean {
  const matches = matcher(pattern);
  return pattern.includes("/") ? matches : (key) => matches(objectName(key));
}
