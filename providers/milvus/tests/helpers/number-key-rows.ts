/**
 * The child a test starts under Node with a small heap: it makes the rows of an answer in which each entity has a dynamic
 * key that is a number, and a sparse vector of one small index, and prints how many they are and the last one as a line of
 * JSON.
 */
import type { QueryResults } from "../../src/client";
import { sparseVectorBytes } from "../../src/placeholder-group";
import { queryResult } from "../../src/results";
import { collectionSchema, fieldSchema, OK_STATUS } from "./described";
import { dynamicColumn, scalarColumn, scalars, vectorColumn, vectors } from "./field-data";

/** Milvus answers a query with at most 16,384 rows. */
const ROWS = 16_384;
const each = <Value>(value: Value) => Array.from({ length: ROWS }, () => value);
const vector = sparseVectorBytes({ indices: [1000], values: [0.5] });

const answer: QueryResults = {
  status: OK_STATUS,
  fields_data: [
    scalarColumn("id", "Int64", scalars("long_data", each("1"))),
    vectorColumn("sparse", "SparseFloatVector", vectors(1001, "sparse_float_vector", { contents: each(vector) })),
    dynamicColumn(each('{"1000": 1}')),
  ],
  collection_name: "c",
  output_fields: [],
  session_ts: "0",
  primary_field_name: "",
};
const schema = collectionSchema("c", [
  fieldSchema({ name: "id", data_type: "Int64", is_primary_key: true }),
  fieldSchema({ name: "sparse", data_type: "SparseFloatVector" }),
  fieldSchema({ name: "$meta", data_type: "JSON", is_dynamic: true }),
]);

const { rows } = queryResult(answer, { schema, limit: ROWS, offset: 0 }, { executionTime: 1 });

process.stdout.write(JSON.stringify({ rows: rows.length, last: rows.at(-1) }));
