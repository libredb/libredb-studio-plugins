---
"@libredb/provider-mssql": minor
---

An agent's read-only statement reads only what the server's databases hold.
A statement that uses `OPENQUERY`, `OPENROWSET`, `OPENDATASOURCE` or `NEXT VALUE FOR`, or that calls a system function not known to only read, is refused.
So is one with a comment right after another character, or with a `$` that has no digits right after it.
A table of a linked server is still read by its four-part name.
A refused statement is not sent, and the refusal says why.
Statements in the editor are not affected.
