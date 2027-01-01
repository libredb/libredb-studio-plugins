/** Names as the tree shows them: shortened by a prefix everybody knows. Every path and every query holds the whole one. */

const PREFIXES: readonly (readonly [prefix: string, address: string])[] = [
  ["rdf", "http://www.w3.org/1999/02/22-rdf-syntax-ns#"],
  ["rdfs", "http://www.w3.org/2000/01/rdf-schema#"],
  ["owl", "http://www.w3.org/2002/07/owl#"],
  ["xsd", "http://www.w3.org/2001/XMLSchema#"],
  ["skos", "http://www.w3.org/2004/02/skos/core#"],
  ["foaf", "http://xmlns.com/foaf/0.1/"],
  ["dc", "http://purl.org/dc/elements/1.1/"],
  ["dcterms", "http://purl.org/dc/terms/"],
  ["dcat", "http://www.w3.org/ns/dcat#"],
  ["void", "http://rdfs.org/ns/void#"],
  ["prov", "http://www.w3.org/ns/prov#"],
  // `http://schema.org/` is another address and stays whole, since two names would be one.
  ["schema", "https://schema.org/"],
  ["geo", "http://www.opengis.net/ont/geosparql#"],
  ["vcard", "http://www.w3.org/2006/vcard/ns#"],
  ["sh", "http://www.w3.org/ns/shacl#"],
];
const LOCAL = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** `address` as `prefix:name`, and whole where no prefix fits. */
export function shownName(address: string): string {
  const [prefix, front] = PREFIXES.find(([, each]) => address.startsWith(each)) ?? [];
  const local = address.slice(front?.length ?? 0);
  return prefix !== undefined && LOCAL.test(local) ? `${prefix}:${local}` : address;
}
