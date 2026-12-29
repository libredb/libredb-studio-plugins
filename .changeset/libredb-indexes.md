---
"@libredb/provider-libredb": minor
---

The package bundles LibreDB 0.4.0.
What a file needs of the server's memory is reckoned from its live records and no longer from its length, so a long file of which little is live opens.
Files whose keys were written in random order open many times faster.
The object tree shows the indexes of a table and a collection and marks nullable columns, and there is an indexes panel.
A nullable column that a row lacks is shown as null.
A `put` or `delete` on a table or a collection keeps its schema, its unique indexes and its other indexes, so a value that breaks one of them is refused; before, it was written past them.
