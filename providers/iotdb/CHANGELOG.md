# @libredb/provider-iotdb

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

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.3

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.1.2

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.1

### Patch Changes

- 9aba56e: Studio no longer lists Apache IoTDB as another product of the table model.

## 0.1.0

### Minor Changes

- a91ca4a: A new provider for Apache IoTDB, over its native protocol, with a connection type for the tree model and one for the table model.
  It lists the paths with their devices and series, and the databases with their tables and views, each with its definition or what the server says of it.
  It runs one statement at a time and reads its rows as they are asked for, with times to the nanosecond.
  Cancel ends a statement on the server, and never one of another connection.
  A read-only connection sends only reads this package knows, and refuses every other statement and function before it connects.
  It has been run against Apache IoTDB 1.3.7 and 2.0.12.

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0
