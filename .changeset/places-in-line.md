---
"@libredb/provider-sdk": minor
---

`createLine` in `@libredb/provider-sdk/net` gives results that are read over several requests a place each, first come first served.
A result that keeps its place to its end never waits for a socket that the results behind it hold.
