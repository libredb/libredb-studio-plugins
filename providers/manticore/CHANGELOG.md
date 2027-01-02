# @libredb/provider-manticore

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

- 0ca5a57: An answer holds at most 1,100,000 rows, where only its cells and its bytes were counted.
- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.1.1

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.0

### Minor Changes

- b9bf4bd: A new provider for Manticore Search.
  It lists the tables, the distributed tables and the percolate tables with their columns and the statement that makes them, and runs SQL with pages past the server's first 1,000 rows and exact whole numbers.
  A search is ended on the server by Cancel, or told as one the server may go on with, and a write, which nothing ends, is followed to its answer and told as what it did.
  A read-only connection sends only the statements the package knows as reads.
  It signs in with a user and a password, with TLS or through an SSH tunnel.
  It has been run against Manticore 27.1.5, 29.9.0 and 32.1.3.
