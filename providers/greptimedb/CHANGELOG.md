# @libredb/provider-greptimedb

## 0.1.5

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.4

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.1.3

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.1.2

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.1

### Patch Changes

- 950f801: A read that is stopped before its first rows says that the server may go on computing it for some time, and its cancel is no longer answered as confirmed.
  The document states what Cancel does to such a read.

## 0.1.0

### Minor Changes

- 47bb19d: A new provider for GreptimeDB over its HTTP interface.
  It lists databases with their tables, views and flows, with their columns, their statement, their state, their partitions and their regions, and runs one statement of SQL or TQL at a time as it was typed, range queries included.
  Whole numbers beyond what a JavaScript number holds, decimals and times of a nanosecond keep every digit.
  A cancelled read is ended, and a cancelled write says what may be left of it.
  On a read-only connection a statement runs only where the package knows it as a read.
  It has been run against GreptimeDB 1.3.0 and 1.3.3.
