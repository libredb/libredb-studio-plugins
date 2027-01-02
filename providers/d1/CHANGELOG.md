# @libredb/provider-d1

## 0.1.12

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.11

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.1.10

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.1.9

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.8

### Patch Changes

- 987cdc4: An answer of D1 may hold 32 MiB, as many as a page of Studio shows, where it could hold the 50 MB that D1 sends: a larger one is refused, and a `LIMIT` or fewer columns read it in parts.
- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.1.7

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.6

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.1.5

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.1.4

### Patch Changes

- 56fdf2c: The README says where to see whether Studio ships the package.

## 0.1.3

### Patch Changes

- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.1.2

### Patch Changes

- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.1.1

### Patch Changes

- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.1.0

### Minor Changes

- 313ed5f: The new Cloudflare D1 provider runs SQL against a D1 database through Cloudflare's D1 REST API, authenticated with an API token.
  It answers open, close, health and console execute; the object tree, monitoring, maintenance and agent reads are not offered yet.
  D1's API rounds an integer past 2^53, so an answer that holds one carries a warning.

### Patch Changes

- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0
