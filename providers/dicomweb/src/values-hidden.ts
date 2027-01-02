/**
 * An archive's text without the values of a search: each value as it was typed, each of its parts, and the forms an address
 * gives them, whatever their case. Every text holds a part of one or two characters by chance, so such a one is taken
 * out only where it stands as a word of its own, and a short number stays. A name of two Chinese characters is no
 * such chance.
 */
const MIN_HIDDEN = 3;
/** How much of a longer value it is found by, since an archive may cut it off anywhere behind that. */
const MAX_SOUGHT = 64;
const LETTER = /\p{L}/u;
const BEYOND_ASCII = /[^ -~]/;
const HIDDEN = "[value]";
/** The longest pattern: a much longer one is refused where the package runs, with the whole of it in the error. */
const MAX_PATTERN = 16_384;
const TOO_MANY = "(the archive's text was left out, since it repeats too many values of this search)";

/** `value`, and the parts an archive may read it as: the members of a list, the ends of a span, the parts of a name. */
const partsOf = (value: string): readonly string[] => [value, ...value.split(","), ...value.split(/[,^=*?\s-]+/)];

const DAY = /^(\d{4})(\d{2})(\d{2})$/;

/** `part` as an archive may write it anew: a day with signs in it, and letters with their accents apart or without them. */
function anew(part: string): readonly string[] {
  const days = ["-", ".", "/"].map((sign) => part.replace(DAY, `$1${sign}$2${sign}$3`));
  const apart = part.normalize("NFD");
  return [...new Set([part, ...days, apart, apart.replaceAll(/\p{M}/gu, "")])];
}

/** `text` as an address and as a form write it, and as JSON does. */
const writtenForms = (text: string): readonly string[] => [
  text,
  encodeURIComponent(text),
  new URLSearchParams({ "": text }).toString().slice(1),
  JSON.stringify(text).slice(1, -1),
];

/** What a text is searched for to find `form`, which ends with no half of a character. */
const soughtOf = (form: string): string => form.slice(0, MAX_SOUGHT).replace(/[\uD800-\uDBFF]$/, "");

/** `form` as a pattern finds it. */
function patternOf(form: string): string {
  const pattern = soughtOf(form).replaceAll(/[\\^$.*+?()[\]{}|/]/g, String.raw`\$&`);
  if (form.length >= MIN_HIDDEN || BEYOND_ASCII.test(form)) return pattern;
  return String.raw`(?<![\p{L}\p{N}])${pattern}(?![\p{L}\p{N}])`;
}

/** How far `text` goes on as `form` does. */
function agreed(text: string, form: string): number {
  let at = 0;
  while (at < form.length && text[at]?.toUpperCase() === form[at]?.toUpperCase()) at += 1;
  return at;
}

/**
 * `text` without the long `forms`. Each is found by its beginning and taken out as far as the text goes on with it, and
 * where that is not the whole of it, up to the next blank.
 */
function withoutLong(text: string, forms: readonly string[], beginnings: RegExp): string {
  let [done, rest] = ["", text];
  for (let found = beginnings.exec(rest); found !== null; found = beginnings.exec(rest)) {
    const behind = rest.slice(found.index);
    const lengths = forms.map((form) => agreed(behind, form));
    const isWhole = forms.some((form, at) => form.length === lengths[at]);
    const left = behind.slice(Math.max(found[0].length, ...lengths));
    done += rest.slice(0, found.index) + HIDDEN;
    rest = isWhole ? left : left.replace(/^\S+/, "");
  }
  return done + rest;
}

export function withoutValues(text: string, values: readonly string[]): string {
  // In capitals, where no letter that the pattern takes for another one differs from it.
  const capitals = text.toUpperCase();
  const forms = new Set(
    values
      .flatMap(partsOf)
      .filter((part) => part.length >= MIN_HIDDEN || LETTER.test(part))
      .flatMap(anew)
      .flatMap(writtenForms)
      .filter((form) => capitals.includes(soughtOf(form).toUpperCase())),
  );
  // The longest first, so no part is taken out of a value and leaves the rest of it.
  const longest = [...forms].toSorted((left, right) => right.length - left.length);
  const long = longest.filter((form) => form.length > MAX_SOUGHT);
  const short = longest.filter((form) => form.length <= MAX_SOUGHT);
  const [beginnings = "", pattern = ""] = [long, short].map((each) => each.map(patternOf).join("|"));
  if (Math.max(beginnings.length, pattern.length) > MAX_PATTERN) return TOO_MANY;
  const rest = long.length === 0 ? text : withoutLong(text, long, new RegExp(beginnings, "iu"));
  return short.length === 0 ? rest : rest.replaceAll(new RegExp(pattern, "giu"), HIDDEN);
}
