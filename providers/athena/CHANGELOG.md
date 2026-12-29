# @libredb/provider-athena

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
