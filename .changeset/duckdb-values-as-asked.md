---
"@libredb/provider-duckdb": patch
---

The lists, structs and other nested values of a large result take less memory and are read faster.
The values of a large row are made when Studio takes the row, and no longer before anybody asked for it.
Where the nested values of a row have more than 250,000 items together, the row shows them as their JSON text, and the result says in which columns: as values they could take many times the size of that text.
Fewer rows with many nested values are read ahead, and a result that is not read ahead whole states no row count of its own, as any large result.
The assistant's reads of many people at once keep the values of one answer at a time.
Such a read counts a row of too many items by its text too, so one close to the read's limit may be refused.
Closing a result while a read of it is under way counts every row of a statement that runs to its end.
A field named `__proto__` in a struct or a variant is shown as any other.
