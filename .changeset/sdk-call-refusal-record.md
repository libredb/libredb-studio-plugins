---
"@libredb/provider-sdk": minor
---

Every `CallRefusalError` carries a frozen record of its refusals under `CALL_REFUSAL_KEY`, `Symbol.for("libredb.call-refusal")`, as a provider error carries its record under `PROVIDER_ERROR_KEY`.
`callRefusalRecord(value)` reads that record from any thrown value, so a host reads a refusal thrown by another copy of the SDK without its class or its name; it answers null for a value that carries none and throws a `TypeError` naming the member of a malformed record.
The error's name, message, `refusals` and `cause` are unchanged.
`CallRefusalError` now throws that `TypeError` for a refusal that is not one, instead of carrying it.
