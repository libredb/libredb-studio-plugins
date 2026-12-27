---
"@libredb/provider-sdk": minor
---

A result source may read its rows from the database as the host asks for them: `readerSource` is the source over a package's own reader, and `rowQueue` holds the rows of a driver that pushes them, which it makes wait at 256 KiB or 10,000 rows.
A source may say as it closes what `execute` could not state yet (`SourceEnd`): its row count, the warnings that came later, how many results followed and the session state after a statement inside a transaction.
The pump hands it on as the page's `sourceEnd` and refuses any other answer by name (`close-answer-unreadable`).
A source states `runsWhole` where its statement runs to its end however few of its rows are read, as every one behind `rowsSource` does; a host that needs a statement's effect and only its first rows closes such a source after them.
`pumpRows` pumps a page and hands the rows of each batch on as it reads them, with their size, keeping none; `pumpPage` is built on it and answers what it did.
`serve` walks a result's JSON texts as its source closes, as Studio does, and carries them with the answer to that close, so a test that read them before closes the source first.
