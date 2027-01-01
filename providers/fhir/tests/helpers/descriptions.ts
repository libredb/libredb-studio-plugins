/** A server's description as a test states it: kinds with their filters, and what the server says of itself. */
import type { Answer } from "../../src/client";
import { type Description, readDescription } from "../../src/description";

type Filters = Readonly<Record<string, string>>;

const PATIENT: Filters = {
  name: "string",
  family: "string",
  gender: "token",
  birthdate: "date",
  identifier: "token",
  organization: "reference",
  "general-practitioner": "reference",
};
const OBSERVATION: Filters = {
  patient: "reference",
  subject: "reference",
  code: "token",
  status: "token",
  date: "date",
  "value-quantity": "quantity",
  "code-value-date": "composite",
};
const KINDS: Readonly<Record<string, Filters>> = {
  Patient: PATIENT,
  Observation: OBSERVATION,
  Organization: { name: "string", url: "uri" },
  Basic: {},
};

export interface Stated {
  readonly kinds?: Readonly<Record<string, Filters>>;
  readonly version?: string;
  readonly url?: string;
  readonly software?: unknown;
  /** The interactions of each kind; all state a search where this is left out. */
  readonly interactions?: Readonly<Record<string, readonly string[]>>;
}

export function statement({ kinds = KINDS, version = "4.0.1", url, software, interactions }: Stated = {}) {
  return {
    resourceType: "CapabilityStatement",
    fhirVersion: version,
    software: software ?? { name: "Test Server", version: "1.2" },
    ...(url === undefined ? {} : { implementation: { description: "a test", url } }),
    rest: [
      {
        mode: "server",
        resource: Object.entries(kinds).map(([type, filters]) => ({
          type,
          interaction: (interactions?.[type] ?? ["read", "vread", "history-instance", "search-type"]).map((code) => ({
            code,
          })),
          searchParam: Object.entries(filters).map(([name, of]) => ({ name, type: of })),
        })),
      },
    ],
  };
}

export const answerOf = (body: unknown, weight = 0): Answer => ({ body, weight });

export const described = (stated: Stated = {}): Description =>
  readDescription(answerOf(statement(stated)), (text) => text);
