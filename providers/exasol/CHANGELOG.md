# @libredb/provider-exasol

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

- 714e381: Added the provider for Exasol.
  It runs SQL over Exasol's WebSocket protocol, always inside TLS with a checked certificate, and shows schemas with their tables, views, functions and scripts, a source for each view, function and script, and panels for the sessions, tables and storage.
  Cancel ends the statement on the server.
  A read-only connection sends only what the package knows as a read, in a session that never commits and runs no pre-processor script.
