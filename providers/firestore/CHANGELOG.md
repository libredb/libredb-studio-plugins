# @libredb/provider-firestore

## 0.1.27

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.26

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.1.25

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.1.24

### Patch Changes

- 0f6354c: What runs under a query timeout near 2147483647 ms, the longest one Studio takes, no longer ends at once with a time-out.

## 0.1.23

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.22

### Patch Changes

- f9f70e2: The documents of a query, a `doc()` and a `getAll()` are read from Firestore as Studio asks for them, where the whole answer was read before the first row was shown.
  The first rows of a large result come as soon as its first documents did, later documents add the columns that none before them had, and the row count of such a result is told at its end.
  
  Several large results that wait take about 4 MiB of memory each, and hold up no other statement.
  An answer of more than 64 MiB is no longer refused; one document of more than 32 MiB as Firestore sends it, or with more than 2,200,000 values, lists and maps, is refused with what to select instead.
  A document with more than 250,000 items in its lists and maps shows them as text.
  
  `getAll()` asks for more than 100 documents in several requests, all as of the time of the first.
- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.1.21

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.20

### Patch Changes

- 2421d69: Each of the maps of a document with a member whose name is a number, such as `2024`, takes a fraction of the memory it took: a small one of them took 12 KB, and takes 350 bytes.

## 0.1.19

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.1.18

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.1.17

### Patch Changes

- a80f566: The status, the reason, the retry delay and the permission's name of an error answer are checked for the credential as the message is, and at most 300 characters of each are shown.
  The link that turns a disabled API on is checked too, and left out when it is longer than 2,000 characters.
  The access token a request carried is looked for in its error answer, beside the secrets of the credential.
  A service account's private key is found with or without the line feed at its end.
- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.1.16

### Patch Changes

- e3ec21e: A message of the server longer than 65,536 characters is not shown; a sentence that says so stands in its place.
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

- 2d000f2: The document says that the capture of the agent's reads is frozen, since the script that recorded it was not ported.
- 92b7e9f: A statement the console refuses, such as one with a syntax error or a write, is answered as not sent, with its place in the statement.
  It was answered as a query error that may have reached Firestore.
  An Explain on a statement that has no plan names the line and column where the statement begins, not those of a comment or a blank line above it.
  The sentences are otherwise the same.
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

- 385f025: A console run whose run id is malformed or already in use is answered as `refused-before-send` with the outcome `not-sent`, and so is an Explain on the emulator, which answers none.
  Each was answered as an ordinary query error whose `outcome` read `unknown`, which tells an API client that the statement may have run.
- 70f11a0: After the server refuses a request that carried a body, the next request goes out on a new connection.
  It could wait for its time limit on the old one, where the server had left the refused body unread and the connection open.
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

- 7657666: The package now carries its own document, `providers/firestore/docs/firestore.md`, covering its connection fields, what it supports, what it refuses, how it was measured against a live server and its security notes.
  The README links to it.
  Some type declarations in the source are reformatted, with no change in behaviour.
  The package is type-checked with TypeScript 7, a change to its development dependencies only.
  The bundle carries the code of `@libredb/provider-sdk` 0.4.0.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
