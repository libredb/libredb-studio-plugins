/** Answers to a search and a history, as a test states them. */
export interface Found {
  readonly kind?: string;
  readonly ids?: readonly (string | number)[];
  readonly included?: readonly string[];
  readonly next?: string;
  readonly self?: string;
  readonly total?: number;
  /** Entries as they are, behind the others. */
  readonly entries?: readonly unknown[];
}

const split = (name: string) => {
  const [resourceType = "", id = ""] = name.split("/");
  return { resourceType, id };
};

export function searchset({ kind = "Patient", ids = [], included = [], next, self, total, entries = [] }: Found = {}) {
  const link = [
    ...(self === undefined ? [] : [{ relation: "self", url: self }]),
    ...(next === undefined ? [] : [{ relation: "next", url: next }]),
  ];
  return {
    resourceType: "Bundle",
    type: "searchset",
    ...(total === undefined ? {} : { total }),
    ...(link.length === 0 ? {} : { link }),
    entry: [
      ...ids.map((id) => ({ resource: { resourceType: kind, id: String(id) }, search: { mode: "match" } })),
      ...included.map((name) => ({ resource: split(name), search: { mode: "include" } })),
      ...entries,
    ],
  };
}
