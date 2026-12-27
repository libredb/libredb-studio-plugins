---
"@libredb/provider-snmp": patch
---

A console command the package refuses, such as a write command or a name it cannot resolve, is answered as `refused-before-send` with the outcome `not-sent`.
It was answered as a query error whose `outcome` read `unknown`, which tells an API client that it may have reached the agent.
The sentences are the same, except for an identifier of one part, such as `walk .1`, which now reads as it does in agent mode.
