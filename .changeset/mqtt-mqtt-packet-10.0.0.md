---
"@libredb/provider-mqtt": patch
---

The package now bundles mqtt-packet 10.0.0's parser, with @platformatic/dynamic-buffer (Apache-2.0) in place of bl, and still none of the driver's packet writer.
A broker that answers the subscription with a SUBACK carrying no reason codes now ends the read with a protocol error naming the malformed packet, where it was read as a granted subscription before.
