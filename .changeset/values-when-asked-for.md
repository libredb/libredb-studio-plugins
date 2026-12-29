---
"@libredb/provider-sdk": minor
---

A package takes less memory for the documents and lists of a large result.

- `readerSource` keeps none of the rows it answered. It held them until the next ones came, so many results that waited each held a batch as values.
- `RowQueue.read` answers at most as many bytes of rows as it is asked for, one row at least, so a package can hold rows as the server sent them and make their values a part at a time.
- `staysText` says whether the documents and lists of a row take 1 MiB or more and have more than 250,000 items together (`ROW_MAX_PARTS`), which are then shown as their text.
- `readerSource` says in which columns a row it answered shows such a text, where its reader names their places (`RowReader.textPlaces`), and `staysTextWarning` is what it says.
- `textInPieces` writes such a text where the server sends the value in another form, in the memory of the text alone.
- `jsonListReader` answers the lists and objects of such a row as the text the server wrote, and says where they stand in their rows (`textPlaces`).
- `compactRecord` makes an object of the keys a database has in the memory a parsed one takes. Node.js can take far more for one that is made key by key. The value codec, `keyRowsByPosition`, `uniquelyKeyedRows` and the copy of a drawn plan make theirs with it.
