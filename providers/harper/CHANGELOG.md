# @libredb/provider-harper

## 0.1.4

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.3

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.1.2

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.1.1

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.0

### Minor Changes

- b196ba0: A new provider for Harper 5, run against Harper 5.3.7 and 5.4.6.
  It runs SQL over the operations API, and shows databases and tables with their columns, keys, indexes and what Harper says of each table.
  Statements that Harper reads in its own way, such as `LIMIT 0` or an unknown function, are refused before they are sent.
  A read-only connection sends no write, and for a super user the server refuses writes too.
  MCP is closed, and agent mode reads only the server's health.
