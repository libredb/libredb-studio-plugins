---
"@libredb/provider-redis": patch
---

A command the package refuses, such as `SUBSCRIBE`, a second command or broken JSON, is answered as `refused-before-send` with the outcome `not-sent`.
It was answered as a query error whose `outcome` read `unknown`, which tells an API client that it may have reached the server.
The sentences are the same.

A JSON command of the wrong shape is refused the same way, with a sentence that says the shape.
Refused now are a `command` that is not a string, an `args` that is not a list, and an object or a list two levels down among the arguments.
Before, `{"command":"DEL","args":"key"}` deleted the keys `k`, `e` and `y`, an object was stored as `[object Object]`, and an `args` of `0`, `false` or `""` was dropped.
Numbers, booleans, `null` and a list among the arguments are sent as before, and the console, the confirmation and the event log read a JSON command the same way.
A number among the arguments no longer breaks `XREAD`, `XREADGROUP`, `CLIENT` and the commands whose reply is read by an option, such as `ZRANGE`.
The confirmation reads a command word as the check for the shared connection does.
