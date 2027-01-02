# @libredb/provider-chromadb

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

- 9bacdc6: An answer of very many small values is read in a fraction of the memory and the time it took, unless it holds a number that JavaScript would round: 990,000 numbers take 29 MiB and 16 ms on Node.js, where they took 97 MiB and 390 ms.
  
  An object with a member named by a number, such as `2024`, counts as ten of the 1,000,000 values an answer may hold, for what Node.js takes for it.
  
  A result that is read part by part takes answers of at most 4 MiB for several records, where one could hold 32 MiB: a larger one is asked for again with fewer records, and the number grows again behind small answers. A single record may still take a whole answer. A `query` is one answer as before.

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

- 0a9cc00: A new provider for Chroma.
  It lists the databases of a tenant with their collections, configurations and sampled metadata keys, and runs one JSON request at a time: records by id or filter, a search by embeddings, or a count.
  Records are added, and updated, upserted or deleted after a confirmation; a delete that names no condition is refused, and a read-only connection refuses every write before it is sent.
  A read goes on at its place while other clients delete and add records, and a query of a collection that never had a record has no rows.
  It has been run against Chroma 1.0.0 and 1.5.9.

### Patch Changes

- 37f509e: A read comes to its end on a server that answers 250 to 299 ids where 300 are asked for.
- e428a40: The JSON of a source document is written by the SDK's `indentedJson`, and its text is unchanged.
- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0
