---
"@libredb/provider-sdk": minor
---

A `query` error can state `position`, where the engine places the fault in the statement the host sent: `providerError("query", { message, position })`.
It is a whole number from 1, in UTF-16 code units, so `statement.slice(position - 1)` begins at the fault, and one past the last unit where the statement ends too early.
`providerError` refuses a value that is not a whole number from 1, and a position on an error of another kind; `isStatementPosition` is the same rule for a host.
The position is a property of the error under `PROVIDER_ERROR_POSITION_KEY`, `Symbol.for("libredb.provider-error-position")`, beside the record and not in it, so a host that does not know the key answers the error as before.
