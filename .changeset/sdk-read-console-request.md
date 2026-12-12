---
"@libredb/provider-sdk": minor
---

The console entry exports `readConsoleRequest`, which reads a console text as `parseConsole` does and answers `{ ok: true, request }` or `{ ok: false, refusal }` instead of throwing the grammar's refusal.
The refusal is the same `ConsoleRefusal` `parseConsole` throws, and anything else thrown passes as itself.
`ConsoleReading` names the answer's type.
`parseConsole` is unchanged.
