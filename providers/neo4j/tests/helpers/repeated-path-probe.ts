/**
 * Converts paths that visit one node 600 times, as the driver makes them: one object at every visit. The test that
 * starts this bundles it for Node.js and gives it an old space that what their JSON would take does not fit.
 */
import neo4j from "neo4j-driver-lite";
import { boundedJsonCell } from "../../src/record-values";

const { Node, Path, PathSegment, Relationship } = neo4j.types;
const one = neo4j.int(1);

/** A path of 600 hops, each from the node with `property` to itself. */
function path(property: unknown) {
  const node = new Node(one, ["X"], { property }, "4:db:1");
  const segments = Array.from({ length: 600 }, (_, index) => {
    const id = neo4j.int(index);
    return new PathSegment(node, new Relationship(id, one, one, "R", {}, `5:db:${index}`, "4:db:1", "4:db:1"), node);
  });
  return new Path(node, node, segments);
}

const cells = [
  path("x".repeat(900_000)),
  path(Array.from({ length: 100_000 }, (_, index) => neo4j.int(index))),
  Array.from({ length: 5 }, () => path("x".repeat(100_000))),
];
console.log(JSON.stringify(cells.map((cell) => boundedJsonCell(cell))));
