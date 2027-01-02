# @libredb/provider-rqlite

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

- bd8b17d: A new provider for rqlite, run against rqlite 8.43.4, 9.4.5 and 10.11.1.
  It runs SQL through any node of a cluster, and shows tables, views, indexes and triggers with their columns, keys and sources.
  A write whose answer is lost or whose run is cancelled is told as carried out, as not run, or as open.
  A read-only connection sends no write, and agent mode and MCP are closed.
