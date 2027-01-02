# @libredb/provider-hive

## 0.1.10

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.9

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.1.8

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.1.7

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.6

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.1.5

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.4

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.1.3

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.1.2

### Patch Changes

- 56fdf2c: The README says where to see whether Studio ships the package.

## 0.1.1

### Patch Changes

- e428a40: Over HTTP, a statement that is stopped before it is sent leaves the session of its tab and the statements that run in it as they are.
- e428a40: Where the statement that opens the session of a tab is stopped, the other statements of the tab that wait for it open a session of their own and run.
  Statements of a tab that find its session stopped share the one that is opened next, so no session is left open without an owner.
- 37f509e: Over the binary transport, a statement that is stopped while it waits for another one of the same tab is answered at once, is not sent, and leaves the session and the other statement as they are.
  A page is read as exactly as many rows as Studio asks for, and the answer says that the page was applied.
- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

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
