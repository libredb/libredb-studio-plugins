---
"@libredb/provider-postgres": minor
---

The sessions panel names who a statement says sent it, read from the comment the sending tool wrote into it, and shows the statement without that comment.
Slow queries are shown without such a comment and name nobody, because the server keeps the comment of a statement's first caller for everybody's calls.
The comment at the end of a statement is read before the statement is cut to 500 characters.
