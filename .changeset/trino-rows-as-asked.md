---
"@libredb/provider-trino": minor
---

A large result of Trino is read as Studio asks for its rows.

- The first rows of a large result come at once, and the rest is read from the coordinator only as far as the page needs it.
- Once the page is full, a statement that only reads is ended on the cluster, which stops its work there. The row count of the whole result is then not known. A session that closes ends such statements too, and submits none that still waits for a connection. Every statement that is not known to only read, one that calls a table function among them, is still read to its end.
- Studio is told of a large row before it is read, and makes room for it first. A row of more than 32 MiB is refused with what to select instead. The refusal of a response of more than 256 MiB is gone.
- One of Studio's own reads, such as the object tree or a panel, is refused past 32 MiB of rows.
- A page that the coordinator does not know any more, as after its restart, is told as that, and a refusal that is to be retried is retried whatever it says.
- Results that wait to be read no longer stand in the way of the tree, the panels and a cancel.
