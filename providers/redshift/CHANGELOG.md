# @libredb/provider-redshift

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

- 56fdf2c: The manifest names the service itself as the product, and no longer the server it was measured with, which Studio would have listed as a product to connect to.
  Its notes say what was measured, and that the service itself was not.
  The README says where to see whether Studio ships the package.

## 0.1.0

### Minor Changes

- 2c0f97d: A new provider for Amazon Redshift, provisioned clusters and Redshift Serverless, over the server's wire protocol.
  It signs in with a database user and a password, runs statements with paged results, cancels them, and shows a statement's plan without running it.
  It lists the databases and their schemas with tables, external tables, views, functions and procedures, and shows the running statements, the slow ones, the sessions and the sizes of tables.
  A read-only connection sends only what it can tell is a read, and lets a statement call only what has the name of one of Redshift's own reading functions.
  It has been run against PostgreSQL's wire protocol and against a server of its tests, and not yet against Amazon Redshift.

### Patch Changes

- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0
