# @libredb/provider-iris

## 0.1.6

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.5

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.1.4

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.1.3

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.2

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.1.1

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.0

### Minor Changes

- 78008b4: A new provider for InterSystems IRIS over the source code API of its web server, without a driver.
  It lists the schemas of a namespace with their tables, views, procedures, functions and triggers, with columns, indexes, keys and sources, and runs one SQL statement at a time.
  A null number is told from a zero, and integers beyond what a JavaScript number holds keep every digit.
  Cancel ends a statement on the server.
  On a read-only connection a statement runs only where every function in it is known to read.
  It has been run against InterSystems IRIS 2026.1 and 2026.3.

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0
