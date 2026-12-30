# @libredb/provider-meilisearch

## 0.1.3

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.2

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.1.1

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.1.0

### Minor Changes

- 10b9c4b: A new provider for Meilisearch.
  It lists the indexes a key may see with their sampled fields, settings and statistics, and runs one JSON request at a time: documents by id or filter, a search, the counts of its facets, or the server's tasks.
  Documents are added, updated and deleted after a confirmation; each write is followed to the end of its task, and a stop cancels that task and says what became of it.
  A write to an index that is not there is refused, a delete that names no condition is refused, and a read-only connection refuses every write before it is sent.
  A read of documents goes on at its place while other clients delete and add some.
  It has been run against Meilisearch 1.35.1 and 1.60.2.

### Patch Changes

- 56fdf2c: The README says where to see whether Studio ships the package.
