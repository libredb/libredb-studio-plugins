---
"@libredb/provider-oracle": patch
---

The driver, node-oracledb, moves from 26.1.0 to 26.2.0, in Thin mode and in Thick mode.
In Thin mode, an `EXPLAIN PLAN` statement may hold bind placeholders: the driver no longer asks for their values, and refuses values handed to it for one (NJS-205).
In Thin mode, each new connection of the pool looks the server's host name up again, where the pool kept the address it found when it opened, so a server that moved to another address is found without reconnecting.
A refusal by the proxy a connect string names now reads "through a proxy" rather than "through a web proxy" (NJS-504).
