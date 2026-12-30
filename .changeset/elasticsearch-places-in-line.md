---
"@libredb/provider-elasticsearch": patch
---

Many large results at once on one connection no longer wait for each other until their time is over.
A result keeps its place among the eight that are read at once until its last page, and the tree, the panels and an agent's reads do not wait behind them.
