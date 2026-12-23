---
"@libredb/provider-postgres": minor
---

An agent's read-only statement calls only functions that read.
The functions it names are looked up in the catalog first, and a `VOLATILE` function of the server or of an extension is refused unless the package knows that it only reads.
A `VOLATILE` function of the database's own is refused where it runs with its owner's rights or is written in an untrusted language; one that only reads can be declared `STABLE`.
A refused statement is not sent, and the refusal names the function and says why.
Statements in the editor are not affected.
