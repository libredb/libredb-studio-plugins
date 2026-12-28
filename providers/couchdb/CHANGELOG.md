# @libredb/provider-couchdb

## 0.1.0

### Minor Changes

- 8d2ca1a: A new provider for Apache CouchDB.
  It lists the databases with their views, indexes, design documents and sampled fields, and runs one JSON request at a time: a Mango query, a view, a list of documents, one document with its open revisions, or a query's plan.
  Documents are made, and changed or deleted by their revision after a confirmation, and a read-only connection refuses every write before it is sent.
  CouchDB's own databases are not opened, and design documents are read and not written.
  It has been run against CouchDB 3.4.3 and 3.5.4, the newer one as a cluster of three nodes too.

### Patch Changes

- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0
