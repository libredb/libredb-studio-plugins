# @libredb/provider-cratedb

## 0.1.0

### Minor Changes

- 5a742bf: Add a provider for CrateDB.
  Statements run over the HTTP interface, and their rows are read part by part as the answer comes.
  The schemas with their tables, views and foreign tables are in the object tree, and three panels show the cluster, the running statements and the largest tables.
  Cancel ends a statement on the server, and a result says when shards of a partitioned table are missing.
  A read-only connection sends queries and their plans alone.
