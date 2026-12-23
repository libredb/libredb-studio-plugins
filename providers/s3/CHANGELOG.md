# @libredb/provider-s3

## 0.3.0

### Minor Changes

- 570e13b: `aws s3 presign s3://bucket/key` makes a link that opens one object without a key, for 15 minutes or for `--expires-in` seconds, one hour at most.
  A connection makes links only where its new Sharing links field is Allowed; a connection saved before the field makes none.
  The object is read with one HEAD first, so a link is never made to an object that is missing or that the key cannot read.
  A link to an archived object says that it opens only once the object is restored.
  The answer says until when the link works and which address it names.
  Agent mode and MCP never make one.
- c61f8a6: The console runs eight writes, one per run: `aws s3 rm`, `cp`, `mb` and `rb`, and `aws s3api delete-object`, `copy-object`, `put-object-tagging` and `abort-multipart-upload`.
  A connection runs them only where its new Writes field is Allowed; a connection saved before the field refuses every write, as does a read-only one, and agent mode and MCP never write.
  Studio's editor asks before each one, and has the connection's name typed for all but a tag set and a new bucket, naming the object, version, upload or bucket and what cannot be undone.
  Each write looks at its target first, so one that is not there is refused, and the answer says what was replaced or deleted and, where the server's answer is enough to name it, the command that brings it back.
  A write whose answer did not arrive says that the server may have carried it out.
  `mv`, `sync`, `--recursive` and `rb --force` are not run, and neither is a copy to or from a local file.

### Patch Changes

- Updated dependencies [bd15e93]
- Updated dependencies [2ca72df]
- Updated dependencies [5df21f5]
  - @libredb/provider-sdk@0.9.0

## 0.2.0

### Minor Changes

- 612d821: A bucket's Source shows its policy, lifecycle rules, CORS rules, default encryption, object lock, public access block and tags, beside its creation date, location and versioning.
  A setting the bucket does not have is said to be absent, and a read the server refuses, does not implement or does not answer in time is a sentence in its own part.
  The console reads them too, and a bucket's event notifications: `aws s3api get-bucket-policy`, `get-bucket-lifecycle-configuration`, `get-bucket-cors`, `get-bucket-tagging`, `get-bucket-encryption`, `get-object-lock-configuration`, `get-public-access-block` and `get-bucket-notification-configuration`.
  Agent mode reads none of them.
- 322caed: `find s3://bucket/prefix --name '*.tfstate'` finds objects without knowing their folder, with `--larger-than` and `--newer-than` beside `--name`.
  S3 has no search, so it reads the listing: up to 50,000 keys a run, up to 500 matches shown, with the number of keys it read and a token to go on from.
  Find on a bucket's row opens one in a tab.
  `aws s3 ls --summarize` now counts every object it can read in 50 requests, not only the 500 rows it shows, and says when its totals are not complete.
  Both stop asking for pages at four fifths of the query timeout, so a long listing on a slow server still shows what was read.
  A host whose SDK is 0.7.0 or older refuses this manifest, whose row action leaves `activates` out, so a host takes this release with SDK 0.8.0 beside it.
- f64550a: An object opens on its content: the preview comes first, and the metadata is the last part.
  A text preview is coloured by the key's extension: YAML, XML and SVG, HTML, CSS, JavaScript, TypeScript, shell, SQL, Markdown, INI, Python, HCL and Dockerfile.
  A PNG, JPEG, GIF, WebP or AVIF image says its type and size in place of a hex dump, and `preview --format hex` still shows its bytes.
  The extension decides before the stored Content-Type does, so a YAML file stored as `application/json` is shown as YAML.
  A key with such an extension that was stored as CSV, TSV or NDJSON is shown as text, and the console's `preview` gives its rows with `--format`.
- 89f492b: An object with versions shows them in its Source, the newest 100 with their ids, dates and sizes, and a deleted object shows what is left of it.
  `--version-id` reads one of them: `preview s3://bucket/key --version-id ID`, and on `aws s3api head-object` and `get-object-tagging`.
  Versions on an object's row lists them in a tab, in a host whose Keys panel has a menu on its rows.
  A server that ignores the version id, as Garage does, is told apart, so its current object is never shown as an older version.
  A refused read of a version names `s3:GetObjectVersion`, the permission it needs, and for its tags `s3:GetObjectVersionTagging`, which Silo and RustFS check as `s3:GetObjectTagging`.
- 447e7cd: A bucket's Source shows its unfinished uploads, the oldest first, with their upload id, start time and age: an upload that was started and never finished takes space and appears in no object listing.
  `aws s3api list-multipart-uploads` and `list-parts` list them, and the parts of one with their sizes, in the console.
  Agent mode reads neither.

### Patch Changes

- 3210bb6: A bucket in the object tree no longer carries a warning sign: its creation date was sent as a status, which Studio draws as a warning.
  A bucket's Source shows its creation date, which was always empty in Studio, or says why there is none.
- 4202dbb: A connection to a Ceph with `rgw_dns_name` set, through a host name it does not know, says that the server took the host name for a bucket name, and names the ways out: the IP address, the endpoint without a bucket in it, or the name in `rgw_dns_name` and a restart.
  With a bucket pinned, such a connection no longer says that the server has no such bucket when the bucket exists.
  The hint under Endpoint host warns of it before the first attempt.
  Ceph 20.2.5 joins the servers the package is checked against.
- Updated dependencies [b45a874]
- Updated dependencies [ea7d0cf]
- Updated dependencies [f29dc6e]
- Updated dependencies [e4854c7]
- Updated dependencies [fb97692]
  - @libredb/provider-sdk@0.8.0

## 0.1.7

### Patch Changes

- eb94cea: Link Studio's security controls page at its new path.

## 0.1.6

### Patch Changes

- Updated dependencies [6173858]
  - @libredb/provider-sdk@0.7.0

## 0.1.5

### Patch Changes

- Updated dependencies [d250d16]
  - @libredb/provider-sdk@0.6.0

## 0.1.4

### Patch Changes

- Updated dependencies [fe05957]
  - @libredb/provider-sdk@0.5.0

## 0.1.3

### Patch Changes

- 7657666: The bundle carries the code of `@libredb/provider-sdk` 0.4.0, with no change in behaviour.

## 0.1.2

### Patch Changes

- d58da52: The Parquet preview now bundles hyparquet 1.35.1 and hyparquet-compressors 1.1.5.
  A delta-encoded UINT32 column whose first value is above 2,147,483,647 now previews its real values, where 3,000,000,000 used to show as 852,516,352.
  An LZ4 page whose last sequence carries no literals now decompresses.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
