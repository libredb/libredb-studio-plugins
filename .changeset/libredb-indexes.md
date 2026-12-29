---
"@libredb/provider-libredb": minor
---

The package bundles LibreDB 0.4.0.
What a file needs of the server's memory is reckoned from its live records and no longer from its length, so a long file of which little is live opens.
Files whose keys were written in random order open many times faster.
The object tree shows the indexes of a table and a collection and marks nullable columns, and there is an indexes panel.
A nullable column that a row lacks is shown as null.
A `put` or `delete` on a table or a collection goes through the library's own lens, which keeps its schema and its indexes.
So a `put` there is refused for a value that is no JSON object, that breaks the schema or a unique index, that names another primary key than its key, or that holds a number JavaScript would round; before, all of these were written.
