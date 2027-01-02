# @libredb/provider-saphana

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

- 01b6985: A new provider for SAP HANA.
  It runs statements with parameters and transactions that DDL is a part of, reads a result with its large objects as rows are asked for, and shows a statement's estimated plan.
  It lists the schemas with their tables, views, procedures, functions, sequences, synonyms and triggers, each with its definition, and the server's sessions, slow statements and tables.
  A read-only connection sends only what it can tell is a query, and the server's own read-only setting stands behind it.
  It has been run against SAP HANA 2.0, express edition, and not against SAP HANA Cloud.

### Patch Changes

- 37f509e: A page is read as exactly as many rows as Studio asks for, and the answer says that the page was applied.
- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0
