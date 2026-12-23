---
"@libredb/provider-postgres": minor
---

An agent's read-only statement is refused where it names a function that the server's catalog does not show to only read.
The functions it names are looked up in the catalog first.
A `VOLATILE` function of the server or of an extension is refused unless the package knows that it only reads, and one of the database's own where it runs with its owner's rights or is written in an untrusted language; one that only reads can be declared `STABLE`.
What a function of the database's own does with its caller's rights stays a matter of that role's rights.
Refused as well are the word `DO`, a name with a character outside ASCII before a parenthesis, and a text that servers read differently, such as a comment right after another character or a backslash right before a quote.
A refused statement is not sent, and the refusal says why.
Statements in the editor are not affected.
