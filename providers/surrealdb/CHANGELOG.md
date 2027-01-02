# @libredb/provider-surrealdb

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

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.3

### Patch Changes

- 8e92d71: Each of the objects of a result with a member whose name is a number, such as `2024`, takes a fraction of the memory it took: a small one of them took 12 KB, and takes 350 bytes.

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

- 6e8a4ff: A new provider for SurrealDB over the server's own gRPC service, from SurrealDB 3.3 on.
  It lists namespaces, databases, tables, relation tables, views and functions with their fields, indexes, record links and source.
  It runs a text of one or several SurrealQL statements as typed, answers its rows while they come, and keeps every digit of an integer and a decimal.
  Cancel ends a statement on the server, a write too.
  A read-only connection runs only a text whose every word and function the package knows as part of a read, and from 4.0 on inside the server's read-only transaction.
  It has been run against SurrealDB 3.3.5 and 4.1.5.
