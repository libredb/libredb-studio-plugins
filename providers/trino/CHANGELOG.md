# @libredb/provider-trino

## 0.3.8

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.3.7

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.3.6

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.3.5

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.3.4

### Patch Changes

- 40188f1: Many large results at once on one connection no longer wait for each other until their time is over.
  A result keeps its place among the sixteen that are read at once until its last page.
- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.3.3

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.3.2

### Patch Changes

- 8d99a18: Where the arrays, maps and rows of a row take 1 MiB or more together and have more than 250,000 items, the row shows them as the text the server wrote, and the result says in which columns, on Trino and on Presto.
  Parsed, they could take many times the size of that text.
  
  The rows of an assistant's read are held as text until its transaction was rolled back, and their values are made then.
- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.3.1

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.3.0

### Minor Changes

- f6c3ff3: Presto is a connection type of its own, tested on 0.300 and 0.287.
  
  - It has the editor with paging and cancel, the tree of catalogs, schemas, tables and views with their sources, the plan, the monitoring panels and Terminate Query.
  - A view's definition can be edited where the server prints whose rights the view runs with, and the plan names the owner whose rights the edit takes away.
  - A read-only connection sends only a statement that reads, in a read-only transaction of the server.
  - Agent mode and MCP's data tools are closed for it.
  
  For a Trino connection two sentences and the close of a session change.
  A connection of type Trino to a Presto server now says that the type is the wrong one.
  A sign-in that is refused with an HTML page is told by its status alone, without the page.
  Closing a session ends a statement that the cluster has not taken up yet as well, and waits for that at most 5 seconds.

### Patch Changes

- 5eb24b3: A cancel on Trino and Presto, and the abort or the deadline of a run, end a statement also where they come before the cluster has taken the statement up, for which they wait up to 5 seconds.
  A statement whose first link was not asked for yet never runs, and one that the cluster has already is ended at once.
  A cancel is answered as done only where the cluster had the statement and the coordinator took the termination, or where the cluster was never asked to run it.
  The documentation says that a cancelled write may have been carried out all the same, and that the edit of a function on Trino makes the connection's user its owner.
- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.2.0

### Minor Changes

- ccc5c0d: A large result of Trino is read as Studio asks for its rows.
  
  - The first rows of a large result come at once, and the rest is read from the coordinator only as far as the page needs it.
  - Once the page is full, a statement that only reads is ended on the cluster, which stops its work there. The row count of the whole result is then not known. A session that closes ends such statements too, and submits none that still waits for a connection. Every statement that is not known to only read, one that calls a table function among them, is still read to its end.
  - Studio is told of a large row before it is read, and makes room for it first. A row of more than 32 MiB is refused with what to select instead. The refusal of a response of more than 256 MiB is gone.
  - One of Studio's own reads, such as the object tree or a panel, is refused past 32 MiB of rows.
  - A page that the coordinator does not know any more, as after its restart, is told as that, and a refusal that is to be retried is retried whatever it says.
  - Results that wait to be read no longer stand in the way of the tree, the panels and a cancel.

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

- 7038279: Where Trino refuses an edited function, the error now points to the right place with an emoji before the fault on its line.
  Until now most emoji there moved the place to the left.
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

- 7657666: The package now carries its own document, `providers/trino/docs/trino.md`, covering its connection fields, what it supports, what it refuses, how it was measured against a live server and its security notes.
  The README links to it.
  The package is type-checked with TypeScript 7, a change to its development dependencies only.
  The bundle carries the code of `@libredb/provider-sdk` 0.4.0.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
