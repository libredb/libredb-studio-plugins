---
"@libredb/provider-postgres": patch
---

A session that opens in a `DateStyle` other than ISO, whether the server, the database, the role or the connection's own startup options name it, is switched to ISO, and the agent's read-only statements are switched inside their own transaction.
A `timestamptz` no longer arrives as NULL there, and a `date` or a `timestamp` arrives as `2026-03-04` instead of `04/03/2026`.
The server then also writes ISO wherever it casts a date to text in that session, in text that a statement stores and in a comparison with a date kept as text too, unless a function sets a `DateStyle` of its own.
The order in which it reads a typed `04/03/2026` stays as it was.
