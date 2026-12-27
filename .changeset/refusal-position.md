---
"@libredb/provider-sdk": minor
---

A `refused-before-send` error may state a `position`, as a `query` error may, so a package whose own parser refuses a statement can say both that nothing was sent and where the statement is wrong.
A host that does not read the position on this kind answers the failure as before, without it.
