# @libredb/provider-ignite

## 0.1.7

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.6

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.1.5

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.1.4

### Patch Changes

- 5d6a260: GridGain 8 is listed as a measured product, and Test Connection and the health call it by its name.
  A read-only connection to it refuses the functions it does not have itself: those of the Calcite engine, `CHARINDEX` and `GETDATE`.
  It also refuses `DISTINCT ON`.
  The tree shows a column without a default on GridGain as such.
  A read-only connection to any server refuses a type behind the number of `TOP` or `LIMIT`, and a query in `CAST`, `CONVERT` or `TABLE` without parentheses of its own.
  It refuses every function among the tables that it does not know, and every cast to `OTHER`.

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
