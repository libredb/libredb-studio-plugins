---
"@libredb/provider-bigquery": patch
---

A statement's rows are read from BigQuery page by page as Studio asks for them, where every page was read before the first row was shown.
The first rows of a large result come as soon as its first page did, a result is no longer cut at 100,000 rows without a word, and its row count is the one BigQuery states.

Several large results that wait take the memory of one page each and hold no connection.
A page of more than 12 MiB, as one with a large row, is transferred again for that.
One row of more than 32 MiB, or with more than 1,000,000 values, arrays and records in it, is refused with what to select instead.

An answer to a statement that is no JSON object, or a result that ends before every row BigQuery counted came, is told as a failure, where it was shown as an empty or a shorter result.
