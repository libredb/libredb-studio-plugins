# @libredb/provider-solr

## 0.1.10

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.9

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.1.8

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.1.7

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.6

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.1.5

### Patch Changes

- 10d1e72: An answer of very many small values is read in a fraction of the memory and the time it took, unless it holds a number that JavaScript would round: 990,000 numbers take 29 MiB and 16 ms on Node.js, where they took 97 MiB and 390 ms.
  
  An object with a member named by a number, such as `2024`, counts as ten of the 1,000,000 values an answer may hold, for what Node.js takes for it.
  
  A result that is read part by part takes answers of at most 4 MiB for several documents, where one could hold 32 MiB: a larger one is asked for again with fewer documents, and the number grows again behind small answers. A single document may still take a whole answer. A search with a `limit` of its own is one answer as before.

## 0.1.4

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.3

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.1.2

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.1.1

### Patch Changes

- 37f509e: A source document is shown without indentation where indenting it would take more than 1,000,000 characters.
- e428a40: The JSON of a source document is written by the SDK's `indentedJson`, and its text is unchanged.
- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.1.0

### Minor Changes

- 31eadca: A new provider for Apache Solr, as a standalone server and as a SolrCloud.
  It lists collections, aliases and cores with their fields, runs searches of Solr's JSON Request API, reads a result page by page as rows are asked for, and shows facets as a table.
  It adds and deletes documents after a confirmation, and refuses every write on a read-only connection before it is sent.
  It has been run against Solr 9.11.0 and 10.1.0.

### Patch Changes

- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0
