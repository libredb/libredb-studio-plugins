# @libredb/provider-spanner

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

- c51c76c: A part of an answer and the row it goes on with may take 96 MiB of memory, two bytes for each character.
  A larger one is refused with a message that says so; a row of texts that Studio can show, of at most 32 MiB, always fits.
  A long list of structs is shown in half the memory it took.
- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.1.5

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.4

### Patch Changes

- 3ef8fa8: In GoogleSQL, Studio asks before a `DELETE`, an `EXPORT DATA` and a `CALL` of `cancel_query` or `compact_all` that stand behind a statement hint, as `@{...} DELETE FROM t WHERE true`, and before an `INSERT OR UPDATE`, with or without the `OR`, which replaces the rows that are there.
  The word `DELETE` is looked for anywhere in the code, so a table defined with `ON DELETE CASCADE` and a column written `delete` without backticks ask too.

## 0.1.3

### Patch Changes

- 9a6c25f: The manifest's grant refuses an SSH tunnel with the same sentence as its connection form, for both dialects.
  A tunnel was refused before as well.

## 0.1.2

### Patch Changes

- fc2783f: Each of the structs of a result with a member whose name is a number, such as `2024`, takes a fraction of the memory it took: a small one of them took 12 KB, and takes 350 bytes.

## 0.1.1

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.1.0

### Minor Changes

- 0fe72b8: A new provider for Google Cloud Spanner, with a connection type for each of its two dialects, GoogleSQL and PostgreSQL.
  It lists tables, views, property graphs, change streams, sequences, models and functions with their columns, indexes, foreign keys and DDL, and runs one statement at a time: a query, a write in a transaction of its own, or a change of the schema that is waited for.
  A write is committed once; a stop says what became of the statement, and a lost answer to a commit is told as a write that may have been made.
  It signs in with a service account key, an authorized user's file or an access token, or connects to an emulator without one.
  A read-only connection refuses writes, changes of the schema, procedures, exports, models and functions it does not know, before anything is sent.
  It has been measured on Google's emulator 1.5.63 and not yet on Google Cloud.

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0
