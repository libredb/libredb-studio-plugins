---
"@libredb/provider-postgres": patch
---

A `json` or `jsonb` document that holds an integer past 2^53 or a number of more digits than a double keeps is answered with the server's own text beside it.
A LibreDB Studio that reads the text writes it in the grid and in the CSV, Markdown, HTML and SQL INSERT exports, so an INSERT stores `{"n": 9007199254740993}` again, where it stored the digits as a JSON string.
A LibreDB Studio that does not read it answers the document as before.
