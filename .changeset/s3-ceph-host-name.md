---
"@libredb/provider-s3": patch
---

A connection to a Ceph with `rgw_dns_name` set, through a host name it does not know, says that the server took the host name for a bucket name, and names the ways out: the IP address, the endpoint without a bucket in it, or the name in `rgw_dns_name` and a restart.
With a bucket pinned, such a connection no longer says that the server has no such bucket when the bucket exists.
The hint under Endpoint host warns of it before the first attempt.
Ceph 20.2.5 joins the servers the package is checked against.
