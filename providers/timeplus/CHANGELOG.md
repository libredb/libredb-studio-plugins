# @libredb/provider-timeplus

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

- 950f801: `DETACH` asks for confirmation in Studio, as `DROP` does: it takes a view or a database out of the tree.

## 0.1.0

### Minor Changes

- 8e3f1c1: The first version of the Timeplus Proton provider.
  It runs every statement of Proton over its HTTP interface, ends a read that waits for new rows after ten seconds with the rows that came, and shows databases, streams, views, dictionaries and functions as the object tree.
