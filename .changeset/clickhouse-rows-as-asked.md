---
"@libredb/provider-clickhouse": minor
---

A large result is read from ClickHouse as Studio asks for its rows, so it takes no more memory than the page that shows it.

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
