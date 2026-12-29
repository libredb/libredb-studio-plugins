---
"@libredb/provider-mongodb": patch
---

A large result takes less memory, and a document of very many items can be shown.

- The documents of a large result wait as the server sent them, and their values are made only as LibreDB Studio takes their rows.
- A document whose fields hold more than 250,000 items together shows its nested documents and lists as their JSON text, with nothing left out, and the result says in which columns.
- `findOne` answers its document, and `distinct` its values, in the same way as `find`.
- The documents of an assistant's read wait in the same way until its session ended, and the values of its `distinct` count by the bytes the server sent, as the documents of its `find` do.
- A field named `__proto__` is shown as any other.
- A list of lists in a field named `constructor`, `toString` or as another member every object has is shown as its values, not as its bytes.
