---
"@libredb/provider-mongodb": minor
---

The documents of a `find` and an `aggregate` are read from the server as Studio asks for them, so a large result takes no more memory than the page that shows it; before, every document of it was held at once.
The replies of the server are asked for by the size of the documents, about 1 MiB each, so a result that waits for its reader holds no more than that beside its page.
The columns are the keys of the documents read first, and a later document adds the keys that none before it had (`RowBatch.newColumns`).
A larger answer states its row count once its last document was read.
A document with a key such as `constructor`, which every JavaScript object has, no longer has the documents without it refused.
