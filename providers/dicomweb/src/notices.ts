/** What is said beside the rows. Each sentence has its one condition in reader.ts. */
import type { SearchRoute } from "./routes";
import { FINDS } from "./filters";

/** `value` as a sentence writes it. */
const count = (value: number): string => value.toLocaleString("en-US");

/** The things a search finds, one and several. */
const counted = (route: SearchRoute, value: number): string => {
  const one = { studies: "study", series: "series", instances: "instance" }[FINDS[route]] ?? FINDS[route];
  return `${count(value)} ${value === 1 ? one : FINDS[route]}`;
};

export const PLUS = "+ is read as a plus sign; write %20 for a blank.";
export const NO_METADATA = "The archive gave no metadata here.";
export const FUZZY =
  "Names that only sound alike may be among these rows, and an archive without fuzzymatching answers as if it were not asked for. The names were not checked.";

export const noMatch = (route: SearchRoute): string => {
  const none = { studies: "No study matches", instances: "No instance matches" }[FINDS[route]] ?? "No series matches";
  return `${none}, or this sign-in may not see those that do.`;
};

export const noneBehind = (route: SearchRoute, offset: number): string =>
  `The archive gave no ${FINDS[route]} from offset ${count(offset)} on. Fewer may match.`;

export const firstOf = (route: SearchRoute, limit: number): string =>
  `The first ${counted(route, limit)}, as limit says. More follow: raise it or take it out.`;

export const several = (route: SearchRoute): string =>
  `These rows were read in more than one answer. What came or went on the archive meanwhile may be missing among these ${FINDS[route]}.`;

export const moved = (route: SearchRoute): string =>
  `The archive's list changed while it was read, so some ${FINDS[route]} may be missing. Run the search again.`;

export const sameAgain = (route: SearchRoute): string =>
  `The archive answered its first ${FINDS[route]} again in the place of further ones, so there may be more than these. Narrow the search.`;

export const unsure = (route: SearchRoute, rows: number): string =>
  `The archive reads this search only from its start, so it cannot be told whether more than these ${counted(route, rows)} match. Narrow the search.`;

export const noFurther = (route: SearchRoute, rows: number): string =>
  `The archive goes on behind the first ${counted(route, rows)} in no way this package knows. Narrow the search.`;

export const unstated = (route: SearchRoute, rows: number, word: string): string =>
  `${counted(route, rows)} of this result ${rows === 1 && FINDS[route] !== "series" ? "does" : "do"} not state ${word}, which was asked for. Only the archive's word says that they fit.`;

export const otherModalities = (rows: number): string =>
  `${counted("studies", rows)} of this result ${rows === 1 ? "does" : "do"} not name in ModalitiesInStudy the kind of device that was asked for. The archive counts it from series it may not show.`;

/** The most elements one sentence names. */
const MAX_NAMED = 10;

export function withoutValue(fields: readonly string[]): string {
  const named = fields.slice(0, MAX_NAMED).join(", ");
  const more = fields.length > MAX_NAMED ? ` and ${count(fields.length - MAX_NAMED)} more` : "";
  return `The archive gave no value for ${named}${more}. Its metadata may have one: GET /studies/<UID>/metadata.`;
}

export const archiveSays = (text: string): string => `The archive says: ${text}`;
