# @libredb/provider-hbase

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

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.1.0

### Minor Changes

- a6d3526: A new provider for Apache HBase, run against HBase 2.5.16, 2.6.7 and 3.0.1 through its REST server.
  It takes `scan`, `get`, `put`, `deleteall`, `describe` and the lists in the words of the hbase shell, and reads rows of any bytes by key, range and prefix.
  The tree shows namespaces, tables, column families and a sample of the columns.
  A read-only connection sends no write, `put` and `deleteall` ask first, and agent mode and MCP are closed.
