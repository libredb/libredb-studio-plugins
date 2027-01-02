# @libredb/provider-databricks

## 0.1.8

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.7

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.1.6

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.1.5

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.4

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.1.3

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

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

- 69d7cd0: A new provider for Databricks.
  It runs SQL on a SQL warehouse, signs in with a personal access token or as a service principal, and shows the catalogs, schemas, tables, views, volumes and functions of Unity Catalog.
  Only a statement of the user starts the warehouse: a start is never sent twice after its answer was lost, and a cancel names the statement and says what became of it.
  A token goes to Databricks' own hosts alone, and a read-only connection refuses every statement the package cannot tell is a read.
  It has not been run against Databricks yet; its document says what was read and what was tried.
