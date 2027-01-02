# @libredb/provider-libredb

## 0.4.4

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.4.3

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.4.2

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.4.1

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.4.0

### Minor Changes

- 865e7e4: `prefix` and `range` answer in pages: Studio shows the first rows of a large collection and loads the next ones when asked, where the whole collection was read before and could end Studio.
  
  An agent's read stops at the first row past its budget.
  
  The object tree and the tables panel stop at 4 MB of names, beside the 10,000 keys there were.
  The folder "Key Prefixes", the overview's count of tables and the tables panel say so.
  
  A value of more than 1 MB is shown as it is stored, and one of more than 32 MB is refused with its key and its size.

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.3.1

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.3.0

### Minor Changes

- 955fba1: The package bundles LibreDB 0.4.0.
  What a file needs of the server's memory is reckoned from its live records and no longer from its length, so a long file of which little is live opens.
  Files whose keys were written in random order open many times faster.
  The object tree shows the indexes of a table and a collection and marks nullable columns, and there is an indexes panel.
  A nullable column that a row lacks is shown as null.
  A `put` or `delete` on a table or a collection goes through the library's own lens, which keeps its schema and its indexes.
  So a `put` there is refused for a value that is no JSON object, that breaks the schema or a unique index, that names another primary key than its key, or that holds a number JavaScript would round; before, all of these were written.

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.2.8

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.2.7

### Patch Changes

- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.2.6

### Patch Changes

- cb97866: Firebird's document says how the rows and the BLOBs of a large result are read.
  LibreDB's document gives the size of a file that fits for the heap Studio's container image takes now, half of the container's memory limit.
- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.2.5

### Patch Changes

- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.2.4

### Patch Changes

- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0

## 0.2.3

### Patch Changes

- Updated dependencies [a10385b]
- Updated dependencies [68f1e43]
- Updated dependencies [ff26c6f]
- Updated dependencies [875c691]
  - @libredb/provider-sdk@0.14.0

## 0.2.2

### Patch Changes

- aaa7cae: A command the console refuses, such as an unknown one or one with a missing argument, is answered as `refused-before-send` with the outcome `not-sent`.
  It was answered as a query error whose `outcome` read `unknown`, which tells an API client that it may have reached the store.
  The sentences are the same.
- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.2.1

### Patch Changes

- 1373ce6: The package bundles LibreDB 0.3.1.
  On Windows the editor opens a database file again whose last commit a crash cut short; it used to refuse such a file from then on.
- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.2.0

### Minor Changes

- 4bc9dea: The package bundles LibreDB 0.3.0.
  A database file opens at once after its container was killed and started again; its own old lock file used to refuse it.
  A file whose last commit a power loss left as zeros opens, and so does a file of 2 GiB or more in the editor.

## 0.1.10

### Patch Changes

- eef4822: Two connections that name one database file, one of them by a symbolic link, now share one handle.
  Each used to open the file on its own, and neither saw what the other saved.
  A symbolic link into a directory that does not exist is refused by the name of that directory.
- 19d18f1: A LibreDB file that does not fit in the server's memory is refused with what it needs and what the operator can change, where opening it stopped Studio for everybody.
  The agent and the operations profile open a file of 2 GiB or more, which failed before.
- Updated dependencies [3bd9bb7]
  - @libredb/provider-sdk@0.11.0

## 0.1.9

### Patch Changes

- Updated dependencies [6bd9b56]
  - @libredb/provider-sdk@0.10.1

## 0.1.8

### Patch Changes

- Updated dependencies [f11c965]
- Updated dependencies [70f11a0]
- Updated dependencies [118f133]
- Updated dependencies [2f253ba]
- Updated dependencies [029f99c]
  - @libredb/provider-sdk@0.10.0

## 0.1.7

### Patch Changes

- Updated dependencies [bd15e93]
- Updated dependencies [2ca72df]
- Updated dependencies [5df21f5]
  - @libredb/provider-sdk@0.9.0

## 0.1.6

### Patch Changes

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

- 7657666: The package now carries its own document, `providers/libredb/docs/libredb.md`, covering its connection fields, what it supports, what it refuses, how it was measured against a live server and its security notes.
  The README links to it.
  Some type declarations in the source are reformatted, with no change in behaviour.
  The package is type-checked with TypeScript 7, a change to its development dependencies only.
  The bundle carries the code of `@libredb/provider-sdk` 0.4.0.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
