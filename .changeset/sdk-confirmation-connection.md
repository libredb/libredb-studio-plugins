---
"@libredb/provider-sdk": minor
---

A confirmation reader can be told the connection its statement would run on, so a package refuses a write the connection does not allow in place of asking for a confirmation of it.
`ConfirmationReader` takes an optional second argument, `ConfirmationConnection`: the connection's `readOnly` mode, its `seedId` where it came from an operator's seed, and `fields`, the values of the fields the engine declares for itself.
The new `confirmationConnection` builds it from the declared fields alone, so no field of the contract, a password among them, is in it, and a declared field that is stored as secret is left out and named in `withheld`.
Told a connection, a reader answers what it answers without one, or a refusal, never fewer operations and never a lighter ask, nor a heavier one.
`checkConfirmationReader` hands the reader the `connection` its options state and finds any other answer as `changed-by-connection`.
A reader that takes the statement alone stays valid, and a LibreDB Studio that hands no connection reads every package as before.
The schema's description of the `package-function` reader says so too, so the schema digest `MANIFEST_SCHEMA_SHA256` changes, and a host and its validator move together.
