# @libredb/provider-clickhouse

## 0.4.3

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.4.2

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.4.1

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.4.0

### Minor Changes

- 1ebb710: The console execute answer carries the statement's figures (`ExecuteAnswer.stats`): a bounded list of provider-described
  items `{ key, label, value, unit?, hint? }`, with an optional `inline: true` marking the figures a person reads at a
  glance, so the host and the UI render the figures a provider gives without knowing any engine's counters.
  The ClickHouse provider describes its statement's rows and bytes read, memory usage of a write (ClickHouse 25.11+),
  the result's rows, the written rows and bytes, the rows it expected to read and the rows before a LIMIT.

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.3.5

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.3.4

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.3.3

### Patch Changes

- 23128bb: The arrays, maps, tuples and documents of a large result take less memory, and a result without floats is read faster.
  The rows that Studio has taken are not kept until the next ones come any more.
  Where the arrays, maps, tuples and documents of a row take 1 MiB or more together and have more than 250,000 items, the row shows them as the text ClickHouse wrote, and the result says in which columns: parsed, they could take many times the size of that text.
- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.3.2

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.3.1

### Patch Changes

- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.3.0

### Minor Changes

- a0170ba: A large result is read from ClickHouse as Studio asks for its rows, so it takes no more memory than the page that shows it.
  
  - A result of any size can be opened: the bound of 256 MiB on the whole answer is gone, and one row may take up to 32 MiB, a page of Studio.
  - A statement that only reads is ended on the server once its page is full. Its row count is stated only where it was read to its end.
  - A failure in the middle of the rows is told in the server's own words, where it was told as a connection that ended too early.
  - A failure that the server writes into its JSON answer, as ClickHouse 24.8 and 25.3 do by default, is told as the statement's failure, where the rows before it passed as the whole result. An answer in the statement's own `FORMAT` is still handed over as it came.
  - Closing a session asks the server to end the reads it still ran there.
  - A statement that the editor cancels while it stands in line for a connection is not sent any more.
  - A cancel is sent also while large results hold all of the session's connections.
  - A failure that quotes a text of very many spaces is told at once, where it kept Studio busy for seconds.
  - An answer in the statement's own `FORMAT` is read up to 16 MiB, and a list of the tree or a panel up to 32 MiB. A larger one is refused with what to ask for instead.
  - ClickHouse ends a result whose rows wait for longer than its `http_send_timeout`, 30 seconds by default, and the failure says so.

### Patch Changes

- 4b33fa8: A name in backticks is read as ClickHouse reads it: a backslash in it escapes the character after it.
- 9e4d5da: An agent's statement of many nested brackets is read once before it is sent, not once for each bracket.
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

- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.2.1

### Patch Changes

- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.2.0

### Minor Changes

- 3bd9bb7: The connection dialog can fill Database from the server's own list, and says that an empty one is the user's own default database.
  The connection string's example is a ClickHouse URL, where it was a MongoDB one.
  A Studio whose SDK is older than the first one with `connection.dialog.containerField` refuses this manifest.

### Patch Changes

- Updated dependencies [3bd9bb7]
  - @libredb/provider-sdk@0.11.0

## 0.1.10

### Patch Changes

- Updated dependencies [6bd9b56]
  - @libredb/provider-sdk@0.10.1

## 0.1.9

### Patch Changes

- 70f11a0: After the server refuses a request that carried a body, the next request goes out on a new connection.
  It could wait for its time limit on the old one, where the server had left the refused body unread and the connection open.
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

- 7657666: The package is type-checked with TypeScript 7, a change to its development dependencies only.
  The bundle carries the code of `@libredb/provider-sdk` 0.4.0.

## 0.1.2

### Patch Changes

- bb34194: An `http://` connection string is refused where the connection's SSL / TLS settings choose a mode that encrypts: write `https://` or `clickhouse://`, or choose `disable`. Where the settings choose no mode, the scheme decides.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
