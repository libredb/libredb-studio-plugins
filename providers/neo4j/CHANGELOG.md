# @libredb/provider-neo4j

## 0.3.7

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.3.6

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.3.5

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.3.4

### Patch Changes

- 0f6354c: What runs under a query timeout near 2147483647 ms, the longest one Studio takes, no longer ends at once with a time-out.

## 0.3.3

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.3.2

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

- e66fb99: A row of more than 600,000 values, map keys counted, a map counted as three and a byte array as three and one more for every 16 bytes, is answered with its largest cells replaced by their sizes, where the bound was 2,000,000 before.
  A row of more than 65,536 such values is read only when it is asked for, as one of more than 1 MiB is.
  
  A map whose keys are numbers takes a fraction of the memory it took: a small one took 12 KB, and takes 350 bytes.
  
  The size of a replaced value is told as `more than N bytes` in a record from 64 KiB on.
  
  An agent's read stops at its byte budget, and its rows wait as text.

## 0.2.3

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.2.2

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.2.1

### Patch Changes

- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.2.0

### Minor Changes

- dba30fc: A result is read from Neo4j as Studio asks for its rows, so a large one takes no more memory than the page that shows it; before, every row of it was held at once.
  A record that is known to take more than 1 MiB is announced to Studio before the rest of it is read, so that room for its row is made first.
  A value too large to show, such as a list of millions of numbers, is dropped as it comes, where before it was built in memory to be measured; its text then says `more than` the size its JSON takes at the least.
  A path that visits a node many times is measured without its text, which took hundreds of megabytes before for a node of one.
  A row that is too large for a page of 32 MiB is answered with its largest values replaced by their sizes, where it failed before, and so is a row of more than 2,000,000 values.
  A result of more than 10,000 columns is refused.
  A run can be cancelled until its last row was read.
  A connection to one server now holds up to 20 Bolt connections, 4 before, since a result whose rows wait keeps its own.
  The tree, the monitoring panels and an agent's statement need their result whole, and fail with a sentence when it is larger than 32 MiB.

### Patch Changes

- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.1.16

### Patch Changes

- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.1.15

### Patch Changes

- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0

## 0.1.14

### Patch Changes

- Updated dependencies [a10385b]
- Updated dependencies [68f1e43]
- Updated dependencies [ff26c6f]
- Updated dependencies [875c691]
  - @libredb/provider-sdk@0.14.0

## 0.1.13

### Patch Changes

- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.1.12

### Patch Changes

- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.1.11

### Patch Changes

- Updated dependencies [3bd9bb7]
  - @libredb/provider-sdk@0.11.0

## 0.1.10

### Patch Changes

- Updated dependencies [6bd9b56]
  - @libredb/provider-sdk@0.10.1

## 0.1.9

### Patch Changes

- 385f025: A statement Studio's read policy refuses is answered as `refused-before-send` with the outcome `not-sent`.
  It was answered as an ordinary query error whose `outcome` read `unknown`, which tells an API client that the statement may have run.
  A statement refused after the server was asked to `EXPLAIN` it stays a query error, because its text reached the server.
- Updated dependencies [f11c965]
- Updated dependencies [70f11a0]
- Updated dependencies [118f133]
- Updated dependencies [2f253ba]
- Updated dependencies [029f99c]
  - @libredb/provider-sdk@0.10.0

## 0.1.8

### Patch Changes

- Updated dependencies [bd15e93]
- Updated dependencies [2ca72df]
- Updated dependencies [5df21f5]
  - @libredb/provider-sdk@0.9.0

## 0.1.7

### Patch Changes

- Updated dependencies [b45a874]
- Updated dependencies [ea7d0cf]
- Updated dependencies [f29dc6e]
- Updated dependencies [e4854c7]
- Updated dependencies [fb97692]
  - @libredb/provider-sdk@0.8.0

## 0.1.6

### Patch Changes

- Updated dependencies [6173858]
  - @libredb/provider-sdk@0.7.0

## 0.1.5

### Patch Changes

- Updated dependencies [d250d16]
  - @libredb/provider-sdk@0.6.0

## 0.1.4

### Patch Changes

- Updated dependencies [fe05957]
  - @libredb/provider-sdk@0.5.0

## 0.1.3

### Patch Changes

- 7657666: The bundle carries the code of `@libredb/provider-sdk` 0.4.0, with no change in behaviour.

## 0.1.2

### Patch Changes

- d58da52: The package now bundles neo4j-driver-lite 6.3.2.
  Nothing a user of the provider sees changes: the driver's new property encryption is not configured, and every value the provider reads decodes as before.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
