# @libredb/provider-sqlite

## 0.3.17

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.3.16

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.3.15

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.3.14

### Patch Changes

- 7d9a400: The document tells how to open Home Assistant's history, while it runs or as a copy, with three statements to start from.

## 0.3.13

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.3.12

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.3.11

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.3.10

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.3.9

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.3.8

### Patch Changes

- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.3.7

### Patch Changes

- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.3.6

### Patch Changes

- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.3.5

### Patch Changes

- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0

## 0.3.4

### Patch Changes

- Updated dependencies [a10385b]
- Updated dependencies [68f1e43]
- Updated dependencies [ff26c6f]
- Updated dependencies [875c691]
  - @libredb/provider-sdk@0.14.0

## 0.3.3

### Patch Changes

- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.3.2

### Patch Changes

- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.3.1

### Patch Changes

- Updated dependencies [3bd9bb7]
  - @libredb/provider-sdk@0.11.0

## 0.3.0

### Minor Changes

- bd141a6: A session whose caller is denied file access now opens confined to its own database instead of being unsupported: a statement that names another file, such as `ATTACH` or `VACUUM INTO`, is refused by SQLite itself.
  It needs Node.js 24.10 or later; on an earlier Node.js such a session is refused, and sessions with file access are unchanged.

### Patch Changes

- 9872c4f: The refusal of another file on a session denied file access names `LIBREDB_ADMIN_FILE_ACCESS`, the server setting that gives an administrator the full reach.
- Updated dependencies [6bd9b56]
  - @libredb/provider-sdk@0.10.1

## 0.2.2

### Patch Changes

- Updated dependencies [f11c965]
- Updated dependencies [70f11a0]
- Updated dependencies [118f133]
- Updated dependencies [2f253ba]
- Updated dependencies [029f99c]
  - @libredb/provider-sdk@0.10.0

## 0.2.1

### Patch Changes

- Updated dependencies [bd15e93]
- Updated dependencies [2ca72df]
- Updated dependencies [5df21f5]
  - @libredb/provider-sdk@0.9.0

## 0.2.0

### Minor Changes

- 297d107: A table's detail lists the index SQLite builds for a `UNIQUE` or a non-rowid `PRIMARY KEY` constraint, `sqlite_autoindex_<table>_<n>`, with its columns and as unique, and states it as its constraint's (`constraint`), so a column made unique by a constraint reads as unique, as one under a `CREATE UNIQUE INDEX` already did.
  The Indexes folder and its count still list only the indexes a user created.
  A host whose SDK is 0.7.0 or older refuses such a detail as `tree-answer-unreadable`, so a host takes this release with SDK 0.8.0 beside it.

### Patch Changes

- e5009ef: The monitoring overview counts, and the Tables and Indexes panels list, a table or an index whose name starts with `sqlite` but not with `sqlite_`, such as `sqliteXledger`, as the object tree already did.
  The Indexes panel and the index count still leave out the `sqlite_autoindex_*` indexes SQLite builds for constraints.
- Updated dependencies [b45a874]
- Updated dependencies [ea7d0cf]
- Updated dependencies [f29dc6e]
- Updated dependencies [e4854c7]
- Updated dependencies [fb97692]
  - @libredb/provider-sdk@0.8.0

## 0.1.5

### Patch Changes

- Updated dependencies [6173858]
  - @libredb/provider-sdk@0.7.0

## 0.1.4

### Patch Changes

- Updated dependencies [d250d16]
  - @libredb/provider-sdk@0.6.0

## 0.1.3

### Patch Changes

- Updated dependencies [fe05957]
  - @libredb/provider-sdk@0.5.0

## 0.1.2

### Patch Changes

- 7657666: `providers/sqlite/docs/sqlite.md` is rewritten from the package's code and now covers its connection fields, where a statement runs, what it supports, what it refuses, how it was measured against a live server, its measurements and its security notes.
  The package is type-checked with TypeScript 7, a change to its development dependencies only.
  The bundle carries the code of `@libredb/provider-sdk` 0.4.0.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
