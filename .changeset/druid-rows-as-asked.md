---
"@libredb/provider-druid": minor
---

A large result of Druid is read as Studio asks for its rows.

- The first rows of a large result come at once, and the rest is read from the server only as far as the page needs it.
- Once the page is full, a statement that only reads is ended on the server. The row count of the whole result is then not known. A session that closes ends such statements too, and sends none that still waits for a connection. Every statement that is not known to only read, one that begins with `SET` among them, is still read to its end.
- Studio is told of a large row before it is read, and makes room for it first. A row of more than 32 MiB is refused with what to select instead. The refusal of an answer of more than 256 MiB is gone.
- One of Studio's own reads, such as the object tree or a panel, is refused past 32 MiB.
- A result that ends early after its rows waited long to be read says that the wait may be why.
- Results that wait to be read no longer stand in the way of the tree, the panels and a cancel.
