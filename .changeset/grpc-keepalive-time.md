---
"@libredb/provider-sdk": minor
---

`openGrpcChannel` takes an optional `keepaliveTimeMs`, the pause between two HTTP/2 pings while a call is open, from 10,000 to 600,000.
A package states it where its server ends a call that was silent for long because of the pings.
Left out, it stays 10,000, so a package that does not state it behaves as before.
