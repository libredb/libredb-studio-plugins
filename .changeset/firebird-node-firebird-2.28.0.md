---
"@libredb/provider-firebird": patch
---

The package now bundles node-firebird 2.28.0, which carries its own fix for a runtime without the chacha20 cipher, so Studio's patch of the driver is gone.
Under Bun a server that requires encryption and offers only ChaCha still refuses the attach as a connection failure, whose words now say that the plugin needs the chacha20 cipher, which the runtime's crypto module does not provide, and name the plugins the server offered.
