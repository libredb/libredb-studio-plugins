---
"@libredb/provider-s3": patch
---

A connection to Ceph through a host name the server does not know says that the server took the host name for a bucket name, and names both ways out: the IP address, or `rgw_dns_name` on the server.
With a bucket pinned, such a connection no longer says that the server has no such bucket when the bucket exists.
The hint under Endpoint host says the same before the first attempt.
Ceph 20.2.5 joins the servers the package is checked against.
