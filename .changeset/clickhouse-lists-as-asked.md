---
"@libredb/provider-clickhouse": patch
---

The arrays, maps, tuples and documents of a large result take less memory, and a result without floats is read faster.
The rows that Studio has taken are not kept until the next ones come any more.
Where the arrays, maps, tuples and documents of a row take 1 MiB or more together and have more than 250,000 items, the row shows them as the text ClickHouse wrote, and the result says in which columns: parsed, they could take many times the size of that text.
