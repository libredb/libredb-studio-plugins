---
"@libredb/provider-mongodb": minor
---

The documents of a `find` and an `aggregate` are read from the server as Studio asks for them, so a large result takes no more memory than the page that shows it; before, every document of it was held at once.
Each reply of the server after the first is asked for as many documents as take about 1 MiB in the driver, by those in the reply before it, and up to 4 MiB once that much of the result was read, so a result that waits for its reader holds little beside its page.
The first reply holds 101 documents, and a reply whose documents turn out larger than the ones before them holds more; the server ends either at 16 MiB.
The columns are the keys of the documents read first, and a later document adds the keys that none before it had (`RowBatch.newColumns`).
A larger answer states its row count once its last document was read.
A document with a key such as `constructor`, which every JavaScript object has, no longer has the documents without it refused.
With `raw=true` in the connection string a `find` and an `aggregate` answer the members of their documents, no longer the bytes.
