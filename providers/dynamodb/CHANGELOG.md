# @libredb/provider-dynamodb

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

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.4

### Patch Changes

- 8c032dd: Items of very many small values are read in a fraction of the memory they took.
  The items of an answer wait as their text, and the values of about 1 MiB of them are made at a time.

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

- 37f509e: A table description with a key, an index or an attribute that is no object, and a sampled item with an attribute that has no type, are refused as an answer that is not one of the DynamoDB API.
  A source document is shown without indentation where indenting it would take more than 1,000,000 characters.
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

- c35884b: A new provider for Amazon DynamoDB and the servers that speak its API.
  It lists the tables with their keys, indexes and sampled attributes, runs JSON requests and PartiQL statements, reads a table page by page as rows are asked for, and says what a read evaluated.
  A write changes one item, asks for confirmation where it can change or remove one, and is refused on a read-only connection before it is sent.
  It has been run against DynamoDB Local 3.3.2 and ScyllaDB 2026.4.2 and not against AWS yet.

### Patch Changes

- e3ec21e: A message of the server longer than 65,536 characters is not shown; a sentence that says so stands in its place.
- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0
