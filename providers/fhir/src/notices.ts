/** What is said beside the rows. Each sentence has its one condition in reader.ts. */
const count = (value: number): string => value.toLocaleString("en-US");

export const NO_MATCH = "No record matches, or this sign-in may not see those that do.";
export const PLUS = "+ is read as a plus sign; write %20 for a blank.";
export const BARE_DAY =
  "A server may read a day alone as its first moment, and leave the rest of it out. For whole days write ge and lt, such as date=ge2026-12-10&date=lt2026-12-11.";
export const NO_VERSION = "The server states no version of this record.";
export const SEVERAL =
  "These rows were read in more than one answer. A record that changed on the server meanwhile may be missing or come twice.";
export const SUBSETTED = "The server left elements out of some records. Read one by itself to see it whole.";
export const WITHOUT_RECORD = "The server named matches without their records. They are not shown.";

export const firstOf = (limit: number): string =>
  `${limit === 1 ? "The first match" : `The first ${count(limit)} matches`}, as _count says. More follow: raise it or take it out.`;

export const fewer = (stated: number, given: number, what: string): string =>
  `The server states ${count(stated)} ${what} and gave ${count(given)}, with no further page. Some are missing here.`;

export const estimated = (total: number): string => `The server estimates that ${count(total)} records match.`;

export const unchecked = (kind: string): string =>
  `This server does not state which filters ${kind} takes, so their names were not checked.`;

export const serverSays = (text: string): string => `The server says: ${text}`;
