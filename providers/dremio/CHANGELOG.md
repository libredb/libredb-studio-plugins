# @libredb/provider-dremio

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

- 9a6c25f: The manifest states that Dremio declares no foreign keys, so Studio's agent is told that there are none to show.

## 0.1.0

### Minor Changes

- 0d68f47: A new provider for Dremio, over the REST API of its console.
  It signs in with a user and a password, or with an access token.
  It lists the spaces and sources with their folders at every depth, and the tables, views, functions and files of each.
  It runs one statement at a time, reads its rows with every digit, and says in which line and column a fault stands.
  Cancel stops the statement in Dremio, and the message says where a change can have been made all the same.
  A read-only connection sends only what this package can tell is a read, and refuses everything else before it is sent.
  It has been run against Dremio 26.0.5, the community edition.
