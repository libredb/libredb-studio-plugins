# @libredb/provider-hive

## 0.1.0

### Minor Changes

- ba449f4: Add the provider for Apache Hive and Apache Impala, which reads Apache Kyuubi as Hive.
  It connects over the binary port or HTTP, with TLS, a user and a password, or an SSH tunnel.
  It shows databases, tables, views and functions, runs statements, reads a large result as it is scrolled, cancels a running statement and shows the plan of a SELECT.
  A read-only connection sends only what the package can tell is a read.

### Patch Changes

- fc1f3b4: Apache Impala has a document of its own, beside the one of Apache Hive and Apache Kyuubi.
- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0
