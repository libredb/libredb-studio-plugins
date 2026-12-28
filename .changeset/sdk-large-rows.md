---
"@libredb/provider-sdk": minor
---

A batch may say two more things of a result that is read as the host asks for it.
`nextRowBytes` is the size of the next row where that row is large by itself and was not read yet, so the host makes room for it before it is in memory; `RowQueue.announce` says it for a driver that pushes its rows, which waits until the next pull asks for the row.
A pull asks for that size with `readsNextRowBytes` in its limit, as the pump's do, and `readerSource` answers a pull that does not without it, so a package that announces its rows still runs in a host of an older SDK.
`newColumns` are columns that come after those the result had so far, which a result of sparse rows adds with the batch that has the first row with them, so a document store need not read every document to state its columns.
The pump hands the added columns on with the rows of their batch and answers them as the page's `newColumns`.
A host of an older SDK refuses a batch that adds columns.
`CONNECTION_REUSE_MAX_BYTES` is the most one statement reads on a connection a package uses again, where the server sends a result without being asked for more: the kernel keeps a larger receive buffer for one that read more, in the memory of Studio's container.
`encodedRowBytes` counts the size of a row without building its text, which took several times the row where it holds many characters that JSON escapes.
The source `readerSource` makes always says an end as it closes, an empty one where its reader has nothing to say, so the host knows that the rows were still coming when `execute` answered and adds the time it waited for them to `executionTimeMs`.
