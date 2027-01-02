# @libredb/provider-meilisearch

## 0.1.9

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.8

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.1.7

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.1.6

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.5

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.1.4

### Patch Changes

- 71e9861: An answer of very many small values is read in a fraction of the memory and the time it took, unless it holds a number that JavaScript would round: 990,000 numbers take 29 MiB and 16 ms on Node.js, where they took 97 MiB and 390 ms.
  
  An object with a member named by a number, such as `2024`, counts as ten of the 1,000,000 values an answer may hold, for what Node.js takes for it.
  
  A result that is read part by part takes answers of at most 4 MiB for several documents, where one could hold 32 MiB: a larger one is asked for again with fewer documents, and the number grows again behind small answers. A single document may still take a whole answer. A read by `ids`, and one with a key that may not see the index's primary key, are one answer as before.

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
