/**
 * The open's two questions: what the server is, and whether it takes the sign-in and a search. The description is
 * given to anyone by many servers, so a sign-in is tried on a search that asks for a number alone and shows nothing
 * of a record. Health asks the second one again and reads its answer with the same function.
 */
import type { Client, Send } from "./client";
import { type Description, readDescription } from "./description";
import { FhirError } from "./errors";
import { countIn } from "./reader";

/** How a server took a search for a number: with one, by refusing it to this sign-in, or by refusing it as such. */
export type Trial =
  | { readonly took: "count" }
  | { readonly took: "sign-in" }
  /** `said` is the server's reason, as a sentence holds it. */
  | { readonly took: "no-count"; readonly said: string };

export interface Opened {
  readonly description: Description;
  /** The kind that was counted. */
  readonly tried: string;
  readonly trial: Trial;
}

/** Kinds of which every server has some and which hold nothing of a patient. */
const PREFERRED = ["Organization", "Practitioner", "ValueSet"];

const NO_SEARCH =
  "This server does not take a search as POST, which this package needs so that no value stands in an address.";

/** The kind that is counted: one that says nothing of patients where there is one. */
export function triedKind({ searchable, kinds }: Description): string {
  const isOfPatients = (name: string): boolean => name === "Patient" || kinds.get(name)?.all.has("patient") === true;
  const first = searchable[0] as string;
  return PREFERRED.find((name) => searchable.includes(name)) ?? searchable.find((name) => !isOfPatients(name)) ?? first;
}

/** Asks for the number of the records of `kind`, with `filter` where there is one. */
export async function askCount(send: Send, kind: string, filter?: readonly [string, string]): Promise<Trial> {
  const form = new URLSearchParams([...(filter === undefined ? [] : [[...filter]]), ["_summary", "count"]]).toString();
  try {
    const { body } = await send({ route: "search", kind, form });
    countIn(body, []);
    return { took: "count" };
  } catch (error) {
    const refused = error instanceof FhirError ? error.refused : undefined;
    if (refused === undefined) throw error;
    const { status, said } = refused;
    if (status === 403) return { took: "sign-in" };
    if ((status === 400 || status === 422) && said !== undefined) return { took: "no-count", said };
    throw [404, 405, 501].includes(status) ? new FhirError("connection", NO_SEARCH) : error;
  }
}

export async function openServer(send: Send, quotes: Client["quotes"]): Promise<Opened> {
  const description = readDescription(await send({ route: "description" }), quotes);
  const tried = triedKind(description);
  return { description, tried, trial: await askCount(send, tried) };
}
