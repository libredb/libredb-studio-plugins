# @libredb/provider-ignite

## 0.1.3

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.2

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.1.1

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.0

### Minor Changes

- 771b0f7: A new provider for Apache Ignite 2, over the server's port for thin clients.
  The tree shows the schemas with their tables and views, columns, keys and indexes, and the editor runs one statement at a time on either of the server's two SQL engines, with pages, plans and Cancel.
  A stopped write says whether the server ended it, and that the rows it changed stay.
  Dates and times are shown in the words the server prints, `BIGINT` and `DECIMAL` with every digit.
  A connection can be marked read-only, and then only statements known as reads are sent.
  Stored objects are shown as their size in this version, and Apache Ignite 3 is not supported.
