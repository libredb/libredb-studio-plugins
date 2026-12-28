# S3 provider fixtures

Every file here is test data for the package's `tests/unit/`, except `captures/`, which the replay in `tests/integration/s3-provider.test.ts` reads, and states where it came from.

## xml/garage-list-objects-ctrl-0x01.xml

Garage v2.4.1's answer to `ListObjectsV2` without `encoding-type`, for a key holding the byte 0x01, copied byte for byte from a raw response body captured against that server on 2026-10-09.
The raw 0x01 inside `<Key>` makes the document ill-formed XML; the reader refuses it as `character`.

## xml/<server>-<shape>.xml

Response bodies measured on 2026-10-09 against MinIO `RELEASE.2025-10-15T17-29-55Z` built from source (`minio-`), Garage `v2.4.1` (`garage-`) and RustFS `1.0.1` (`rustfs-`), each copied byte for byte from the body section of a raw response captured against that server:
`list-objects-url` is `lov2-enc-url-sp`, `list-objects-delim` is `lov2-a-delim`, `location` is `getbucketlocation`, `versioning` is `getbucketversioning`, `tagging` is `get-tagging`, `versions` is `listversions-ver`, `error` is `err-nosuchkey`, and `buckets` is `lb-plain`.
The documents carry bucket names, key names and server-generated ids of the probe data, and no credential.

## xml/ceph-<case>.xml

Ceph v20.2.5's three answers to a bucket it does not have, copied byte for byte from raw response bodies captured on 2026-12-22 against the `ceph` server of `tests/fixtures/docker/compose.yml`, whose `rgw_dns_name` is `s3.ceph.test`:
`host-as-bucket-list-buckets` is ListBuckets through the host name `localhost`, `host-as-bucket-list-objects` is ListObjectsV2 on `studio-demo`, which exists, through the same name, and `no-such-bucket` is ListObjectsV2 on `no-such-bucket` through `127.0.0.1`.
`BucketName` is the bucket the server looked for, so in the first two it is the host name.

## captures/

What each fixture server answered the `s3` provider, one scenario per file, written only by `tests/live/s3-evidence.ts`; its own `README.md` holds the sets, the scrub and the digest table.
