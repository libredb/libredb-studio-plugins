# @libredb/provider-athena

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

- 56fdf2c: The boxes for the region, the workgroup and the address of the results take them as they are typed: a phone's keyboard no longer corrects them or capitalizes their first letter.
- 56fdf2c: The manifest names the service itself as the product, and no longer the server it was measured with, which Studio would have listed as a product to connect to.
  Its notes say what was measured, and that the service itself was not.
  The README says where to see whether Studio ships the package.

## 0.1.0

### Minor Changes

- 47aa748: A new provider for Amazon Athena.
  It lists the data sources, databases, tables and views of the AWS Glue Data Catalog and runs one SQL statement at a time in the connection's workgroup; opening, testing, listing and the panels run no query, while a click on a table shows its first rows and is a billed statement as any other.
  A result says how much it scanned.
  Cancel stops a statement by its id and says "cancelled" only when Athena does, and a read-only connection refuses what it cannot tell is a read before it is sent.
  Athena writes the result of every statement to S3, or to storage of its own where the workgroup says so, of a read on a read-only connection too.
  It has not been run against Amazon Athena yet: what it says about Athena was read in AWS's documentation.

### Patch Changes

- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0
