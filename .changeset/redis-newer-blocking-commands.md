---
"@libredb/provider-redis": patch
---

The console refuses `BLMOVEM` (Redis 8.10) and `BZMOVE` (Redis 8.12), as it refuses the other blocking commands: either one held the connection every user of a stored connection shares, so every later request waited behind it.
