---
"@libredb/provider-sparkplug": patch
---

The package now bundles mqtt-packet 10.0.0's parser, with @platformatic/dynamic-buffer (Apache-2.0) in place of bl, and still none of the driver's packet writer.
The parser refuses more malformed packets than 9.0.2 did, such as a SUBACK with no reason codes, and each such packet ends the read as a refused frame.
