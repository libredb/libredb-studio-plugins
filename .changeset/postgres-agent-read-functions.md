---
"@libredb/provider-postgres": minor
---

The functions an agent's read-only statement names are looked up in the server's catalog before it is sent, and some of them are refused.
A `VOLATILE` function of the server or of an extension is refused unless the package knows that it only reads, and one of the database's own where it runs with its owner's rights or is written in an untrusted language; one that only reads can be declared `STABLE`.
What a function of the database's own does with its caller's rights stays a matter of that role's rights.
Refused as well are the word `DO`, a name before a parenthesis that holds anything but ASCII letters, digits, `_` and `$`, and a text that servers read differently, such as a comment right after another character or a backslash right before a quote.
A refused statement is not sent, and the refusal says why.
Statements in the editor are not affected.
