/**
 * The usual types of an element as one line of text: a code, a reference, a measured value, a period, an identifier, a
 * name. A form is taken by the members alone, and only where the element has none outside of it, so nothing is left
 * out without a word: every other element is shown as its JSON.
 *
 * Written after the datatypes of FHIR 4.0.1 (hl7.org/fhir/datatypes.html), whose content is under CC0.
 */
import { isObject, isRawNumber, type JsonObject } from "./answer";

type Form = (value: JsonObject) => string | undefined;

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

/** Whether `value` has members of `names` alone, each a text. */
const hasTexts = (value: JsonObject, names: readonly string[]): boolean =>
  Object.entries(value).every(([name, member]) => names.includes(name) && isText(member));

const words = (parts: readonly unknown[]): string => parts.filter(isText).join(" ");
/** `text` with `more` in brackets, where there is some. */
const beside = (text: string, more: unknown): string => (isText(more) ? `${text} (${more})` : text);
/** A code or a number with the system it is of. */
const within = (system: unknown, value: unknown): string =>
  isText(system) ? `${system}|${words([value])}` : words([value]);

const coding: Form = (value) => {
  const { system, code, display } = value;
  if (!hasTexts(value, ["system", "code", "display"]) || (code === undefined && display === undefined))
    return undefined;
  return code === undefined && isText(system) ? undefined : words([within(system, code), display]);
};

const concept: Form = (value) => {
  const { text, coding: codes, ...others } = value;
  if (Object.keys(others).length > 0 || (text !== undefined && !isText(text))) return undefined;
  const code = codes === undefined ? undefined : eachOf(codes, coding);
  if (code === undefined) return codes === undefined && isText(text) ? text : undefined;
  return isText(text) ? beside(text, code) : code;
};

const reference: Form = (value) =>
  hasTexts(value, ["reference", "display"]) && isText(value.reference)
    ? beside(value.reference, value.display)
    : undefined;

const quantity: Form = ({ value: figure, ...others }) => {
  if (typeof figure !== "number" && !isRawNumber(figure)) return undefined;
  if (!hasTexts(others, ["comparator", "unit", "system", "code"])) return undefined;
  const { comparator, unit, system, code } = others;
  if (isText(system) && code === undefined) return undefined;
  return beside(
    words([comparator, JSON.stringify(figure), unit]),
    code === undefined ? undefined : within(system, code),
  );
};

const period: Form = (value) => {
  const { start, end } = value;
  if (!hasTexts(value, ["start", "end"])) return undefined;
  if (isText(start)) return isText(end) ? `${start} to ${end}` : `from ${start}`;
  return isText(end) ? `until ${end}` : undefined;
};

/** An identifier, and a number or an address somebody is reached at. */
const identifier: Form = (value) =>
  hasTexts(value, ["system", "value", "use"]) && isText(value.value)
    ? beside(within(value.system, value.value), value.use)
    : undefined;

const isTexts = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.length > 0 && value.every(isText);

const humanName: Form = (value) => {
  const { prefix, given, suffix, ...others } = value;
  const lists = [prefix, given, suffix];
  if (!hasTexts(others, ["family", "use"]) || !lists.every((each) => each === undefined || isTexts(each))) {
    return undefined;
  }
  if (others.family === undefined && given === undefined) return undefined;
  const [before, first, behind] = lists.map((each) => (isTexts(each) ? each : []));
  return beside(words([...(before ?? []), ...(first ?? []), others.family, ...(behind ?? [])]), others.use);
};

const FORMS: readonly Form[] = [coding, concept, reference, quantity, period, identifier, humanName];

/** `value` in `form`, and a list where every member of it takes the form. */
function eachOf(value: unknown, form: Form): string | undefined {
  const members = Array.isArray(value) ? (value as readonly unknown[]) : [value];
  const texts = members.map((member) => (isObject(member) ? form(member) : undefined));
  return texts.length > 0 && texts.every(isText) ? texts.join("; ") : undefined;
}

/** The text of `element`, or undefined where it is of no such type or holds more than its form says. */
export function shortForm(element: unknown): string | undefined {
  for (const form of FORMS) {
    const text = eachOf(element, form);
    if (text !== undefined) return text;
  }
  return undefined;
}
