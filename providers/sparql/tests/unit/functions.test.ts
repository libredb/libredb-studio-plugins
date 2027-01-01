/** The queries Studio writes for a class, each of which the gate passes. */
import { describe, expect, test } from "bun:test";
import { SPARQL_FUNCTIONS } from "../../src/functions";
import { readQuery } from "../../src/gate";

const { sparqlTable, sparqlSelect, sparqlRowAction } = SPARQL_FUNCTIONS.sparql;
const ORDER = ["http://example.org/g/orders", "http://example.org/ns#Order"];
const IN_DEFAULT = ["Default graph", "http://example.org/ns#Order"];

test("the subjects of a class in a graph and in the default graph", () => {
  const inGraph = `SELECT ?subject ?property ?value WHERE {
  GRAPH <http://example.org/g/orders> { ?subject a <http://example.org/ns#Order> ; ?property ?value . }
}
LIMIT 500`;
  const inDefault = `SELECT ?subject ?property ?value WHERE {
  ?subject a <http://example.org/ns#Order> ; ?property ?value .
}
LIMIT 500`;
  for (const write of [sparqlTable, sparqlSelect, (path: readonly string[]) => sparqlRowAction(path, "instances")]) {
    expect(write(ORDER)).toBe(inGraph);
    expect(write(IN_DEFAULT)).toBe(inDefault);
  }
});

test("the number of its subjects", () => {
  expect(sparqlRowAction(ORDER, "count")).toBe(
    "SELECT (COUNT(DISTINCT ?subject) AS ?subjects) WHERE { GRAPH <http://example.org/g/orders> { ?subject a <http://example.org/ns#Order> } }",
  );
  expect(sparqlRowAction(IN_DEFAULT, "count")).toBe(
    "SELECT (COUNT(DISTINCT ?subject) AS ?subjects) WHERE { ?subject a <http://example.org/ns#Order> }",
  );
});

test("every text passes the gate of both kinds of connection", () => {
  const names = ["http://example.org/it's#a", "http://example.org/caf\u00e9", "urn:x", "http://example.org/%20"];
  for (const name of names) {
    for (const path of [
      ["Default graph", name],
      [name, name],
    ]) {
      for (const text of [sparqlTable(path), String(sparqlRowAction(path, "count"))]) {
        for (const readOnly of [false, true]) expect(readQuery(text, readOnly).form).toBe("SELECT");
      }
    }
  }
});

describe("an address no query can hold", () => {
  test.each(
    [...'<>"{}|^`\\ \n\u0000\u200d', "\ud800"]
      .map((sign) => `http://example.org/a${sign}b`)
      .concat("sql:x", "//x", "a#b"),
  )("%j", (name) => {
    const said = "The name of this class or its graph cannot be written in a query.";
    for (const path of [
      ["Default graph", name],
      [name, "http://example.org/a"],
    ]) {
      expect(() => sparqlTable(path)).toThrow(said);
      expect(() => sparqlSelect(path)).toThrow(said);
      expect(sparqlRowAction(path, "instances")).toBeNull();
      expect(sparqlRowAction(path, "count")).toBeNull();
    }
  });
});

test("a path of another length and an action of another name are refused", () => {
  for (const path of [[], ["a"], ["a", "b", "c"]]) {
    expect(() => sparqlTable(path)).toThrow("An object of SPARQL is a class in a graph.");
    expect(() => sparqlRowAction(path, "count")).toThrow("An object of SPARQL is a class in a graph.");
  }
  expect(() => sparqlRowAction(ORDER, "drop")).toThrow("A class of SPARQL has no such action.");
});
