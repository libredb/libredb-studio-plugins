# @libredb/provider-cassandra

## 0.2.8

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.2.7

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.2.6

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.2.5

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.2.4

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.2.3

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.2.2

### Patch Changes

- 08d27b1: A large result takes less memory while it waits and while it is read.
  
  - A page of a result is held as the bytes the server sent, and its rows are made into values only as Studio takes them.
  - A row with more than 250,000 items in its lists, sets, maps, tuples, vectors and user-defined types shows them as their JSON text, and a warning names the columns.
  - A map or a user-defined type shows an entry or a field named `__proto__`, which was left out.
  - After an answer with a value that cannot be read, the connection answers the next statement.
  - A statement with a column named `group` and no `GROUP BY` is no longer read in the larger pages of one that groups its rows.
  - The assistant's reads of many people at once keep the values of one answer at a time, and an answer past the byte budget is read no further than that.
    Such a read counts a row of too many items by its text too, so one close to the budget may be refused.
- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.2.1

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.2.0

### Minor Changes

- 0abb3fa: A result is read from the server page by page as Studio asks for its rows, so a large one takes no more memory than the page that shows it.
  A statement run without a row limit now answers every row; before, it answered the first 5000 and did not say that there were more.
  A row larger than 32 MiB is not read: the statement is refused with the size of the row and what to select instead.
  A statement that writes is sent once whatever it answers, and where its answer is too long to read the refusal says that it ran.
  The object tree, the panels and the agent's reads refuse an answer of more than 32 MiB.

### Patch Changes

- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.1.16

### Patch Changes

- 9e4d5da: An agent's statement of many nested brackets is read once before it is sent, not once for each bracket.
- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.1.15

### Patch Changes

- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.1.14

### Patch Changes

- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0

## 0.1.13

### Patch Changes

- Updated dependencies [a10385b]
- Updated dependencies [68f1e43]
- Updated dependencies [ff26c6f]
- Updated dependencies [875c691]
  - @libredb/provider-sdk@0.14.0

## 0.1.12

### Patch Changes

- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.1.11

### Patch Changes

- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.1.10

### Patch Changes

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

- 7657666: The package now carries its own document, `providers/cassandra/docs/cassandra.md`, covering its connection fields, what it supports, what it refuses, how it was measured against a live server and its security notes.
  The README links to it.
  Some type declarations in the source are reformatted, with no change in behaviour.
  The package is type-checked with TypeScript 7, a change to its development dependencies only.
  The bundle carries the code of `@libredb/provider-sdk` 0.4.0.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
