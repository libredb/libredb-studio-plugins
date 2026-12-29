# @libredb/provider-questdb

## 0.1.2

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.1.1

### Patch Changes

- 56fdf2c: The README says where to see whether Studio ships the package.

## 0.1.0

### Minor Changes

- 2e69096: A new provider for QuestDB over its HTTP interface.
  It lists tables, views, materialized views and live views with their columns, their statement, their state and their partitions, and runs one SQL statement at a time, `SAMPLE BY`, `LATEST ON` and `ASOF JOIN` included.
  A page is asked for beside the statement, so the text is sent as it was typed, and integers beyond what a JavaScript number holds keep every digit.
  Cancel ends a write on the server and says whether it did.
  On a read-only connection a statement runs only where the server itself called the same text a read.
  It has been run against QuestDB 9.3.5 and 10.4.0.

### Patch Changes

- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0
