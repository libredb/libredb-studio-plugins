---
"@libredb/provider-mtconnect": patch
"@libredb/provider-netconf": patch
"@libredb/provider-opcua": patch
"@libredb/provider-snmp": patch
---

The security notes say which connections `DB_HTTP_BLOCK_PRIVATE_HOSTS` covers: every connection but an entry of the operator's own seed file read with `SEED_LITERAL_VALUES` off.
They also say that link-local addresses and AWS's IPv6 instance metadata address are refused for every connection, whether or not the flag is on.
