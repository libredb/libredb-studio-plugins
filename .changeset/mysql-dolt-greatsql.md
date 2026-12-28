---
"@libredb/provider-mysql": patch
---

Dolt 2.9.1 and GreatSQL 8.4.4-5 are listed as measured products, each with what differs there, and the overview names them instead of calling both MySQL.
Agent sessions are refused on Dolt by name; on GreatSQL their read-only boundary was measured and holds.
A server that does not answer `@@version_comment`, or answers it empty, is refused under the agent profile as well, since some products name themselves only there.
