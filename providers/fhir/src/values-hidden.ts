/**
 * A server's text without the values of a search: each value as it was typed, each of its parts, and the forms an address
 * gives them, whatever their case. Every text holds a part of one or two characters by chance, so such a one is taken
 * out only where it stands as a word of its own, and a short number stays. A name of two Chinese characters is no
 * such chance.
 */
const MIN_HIDDEN = 3;
/** What a longer value is found by, since a server may cut it off anywhere behind that. */
const MAX_SOUGHT = 64;
const LETTER = /\p{L}/u;
const BEYOND_ASCII = /[^ -~]/;
const HIDDEN = "[value]";
/** The longest pattern: a much longer one is refused where the package runs, with the whole of it in the error. */
const MAX_PATTERN = 16_384;
const TOO_MANY = "(the server's text was left out, since it repeats too many values of this search)";

/** `value`, and the parts a server may read it as: the alternatives, a code without its system, a date alone. */
function partsOf(value: string): readonly string[] {
  const parts = value.split(/[,|$\s/]+/);
  const bare = [...parts, ...value.split(/[,|$]/)].map((part) => part.replace(/^[a-z]{2}(?=\d)/, ""));
  return [value, value.replaceAll(/\\([,|$\\])/g, "$1"), ...parts, ...bare];
}

/** `text` as an address and as a form write it, and as JSON does. */
const writtenForms = (text: string): readonly string[] => [
  text,
  encodeURIComponent(text),
  new URLSearchParams({ "": text }).toString().slice(1),
  JSON.stringify(text).slice(1, -1),
];

/** What a text is searched for to find `form`. */
const soughtOf = (form: string): string => form.slice(0, MAX_SOUGHT);

/** `form` as a pattern finds it. */
function patternOf(form: string): string {
  const pattern = soughtOf(form).replaceAll(/[\\^$.*+?()[\]{}|/]/g, String.raw`\$&`);
  if (form.length > MAX_SOUGHT) return String.raw`${pattern}\S*`;
  if (form.length >= MIN_HIDDEN || BEYOND_ASCII.test(form)) return pattern;
  return String.raw`(?<![\p{L}\p{N}])${pattern}(?![\p{L}\p{N}])`;
}

export function withoutValues(text: string, values: readonly string[]): string {
  // In capitals, where no letter that the pattern takes for another one differs from it.
  const capitals = text.toUpperCase();
  const forms = new Set(
    values
      .flatMap(partsOf)
      .filter((part) => part.length >= MIN_HIDDEN || LETTER.test(part))
      .flatMap(writtenForms)
      .filter((form) => capitals.includes(soughtOf(form).toUpperCase())),
  );
  if (forms.size === 0) return text;
  // The longest first, so no part is taken out of a value and leaves the rest of it.
  const longest = [...forms].toSorted((left, right) => right.length - left.length);
  const pattern = longest.map(patternOf).join("|");
  return pattern.length > MAX_PATTERN ? TOO_MANY : text.replaceAll(new RegExp(pattern, "giu"), HIDDEN);
}
