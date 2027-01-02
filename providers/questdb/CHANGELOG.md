# @libredb/provider-questdb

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

- 64f10e1: A row whose arrays take 1 MiB or more together and have more than 250,000 items shows them as the server's own text, and the result says in which columns: read, they could take many times the size of that text.
  A row with more than 2,000,000 values in its arrays is shown so too, where it was refused.
- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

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
