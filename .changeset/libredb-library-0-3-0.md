---
"@libredb/provider-libredb": minor
---

The package bundles LibreDB 0.3.0.
A database file opens at once after its container was killed and started again; its own old lock file used to refuse it.
A file whose last commit a power loss left as zeros opens, and so does a file of 2 GiB or more in the editor.
