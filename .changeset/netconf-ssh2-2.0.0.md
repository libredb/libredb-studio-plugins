---
"@libredb/provider-netconf": patch
---

The package now bundles ssh2 2.0.0.
Where Node.js supports it, the connection now offers the key exchange `mlkem768x25519-sha256` first, and a device that does not know it is met with the ones offered before.
The `zlib` compression is no longer offered, while `none` and `zlib@openssh.com` still are.
