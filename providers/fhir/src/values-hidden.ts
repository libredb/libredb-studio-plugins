/**
 * A server's text without the values of a search: each value as it was typed, each of its parts, and the forms an address
 * gives them, whatever their case. A part of fewer than three characters stays, since every text holds it by chance.
 */
const MIN_HIDDEN = 3;
const HIDDEN = "[value]";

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

export function withoutValues(text: string, values: readonly string[]): string {
  const forms = new Set(
    values
      .flatMap(partsOf)
      .filter((part) => part.length >= MIN_HIDDEN)
      .flatMap(writtenForms),
  );
  if (forms.size === 0) return text;
  // The longest first, so no part is taken out of a value and leaves the rest of it.
  const longest = [...forms].toSorted((left, right) => right.length - left.length);
  const pattern = longest.map((form) => form.replaceAll(/[\\^$.*+?()[\]{}|/-]/g, String.raw`\$&`)).join("|");
  return text.replaceAll(new RegExp(pattern, "gi"), HIDDEN);
}
