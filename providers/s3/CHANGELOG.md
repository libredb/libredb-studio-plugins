# @libredb/provider-s3

## 0.4.19

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.4.18

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.4.17

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.4.16

### Patch Changes

- 937cc7a: MinIO, Garage, RustFS, Ceph and SeaweedFS are listed as measured products, each with its versions and its notes.

## 0.4.15

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.4.14

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.4.13

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.4.12

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.4.11

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.4.10

### Patch Changes

- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.4.9

### Patch Changes

- e3ec21e: A message of the server longer than 65,536 characters is not shown; a sentence that says so stands in its place.
- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.4.8

### Patch Changes

- 6edc81e: The package now bundles hyparquet 1.35.3.
  A Parquet column that only the logical type declares to be a DATE or a DECIMAL now shows as a date or a decimal in the preview, not as the integer it is stored as.
- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.4.7

### Patch Changes

- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0

## 0.4.6

### Patch Changes

- Updated dependencies [a10385b]
- Updated dependencies [68f1e43]
- Updated dependencies [ff26c6f]
- Updated dependencies [875c691]
  - @libredb/provider-sdk@0.14.0

## 0.4.5

### Patch Changes

- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.4.4

### Patch Changes

- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.4.3

### Patch Changes

- Updated dependencies [3bd9bb7]
  - @libredb/provider-sdk@0.11.0

## 0.4.2

### Patch Changes

- Updated dependencies [6bd9b56]
  - @libredb/provider-sdk@0.10.1

## 0.4.1

### Patch Changes

- 70f11a0: After the server refuses a request that carried a body, the next request goes out on a new connection.
  It could wait for its time limit on the old one, where the server had left the refused body unread and the connection open.
- bd81d6d: The preview of a gzip-compressed JSON object whose gzip data is damaged or breaks off now says so, where it said that the document is larger than a preview reads.
  A CSV, TSV or NDJSON object stored so no longer says that its last record or line was cut by the size of the read.
  Broken gzip data that leaves nothing decoded to show is told as broken, where the preview said that it is not gzip data or holds only blank characters.
  A CSV, TSV or NDJSON preview without one whole record or line no longer says that the text it shows is not shown.
  A gzip-compressed text of exactly 1,000,000 decoded bytes, or one followed by padding that reaches past the read, is previewed as the whole text it is.
- 2f253ba: On a connection that allows no writes, or is read-only, a write command is refused at once, in place of a dialog that asks for the connection's name and speaks of a deletion that cannot happen.
  It takes a LibreDB Studio that tells the package the connection; an older one still asks first, and the command is refused when it runs, as before.
- b45a43d: The hex preview of a gzip-compressed object no longer names the part Studio decoded as the object's size: where more follows, it says how many decoded bytes are shown and that more follow.
  The sentence above the hex preview of gzip content counts the decoded bytes that are shown, and above a text it leaves out a character that the read cut in two.
  The Metadata part of an object's Source shows its tags as a list of `Key` and `Value`, so a tag key that the server holds twice, as Ceph allows, is shown with both its values.
- f11c965: On Ceph, the read that follows the public access block of a bucket that has none no longer fails on the second body Ceph writes after that answer.
  The connection is now closed after each read of a public access block, on every server.
- 6154b72: A console run whose run id is malformed or already in use is answered as `refused-before-send` with the outcome `not-sent`.
  It was answered as an ordinary query error whose `outcome` read `unknown`, which tells an API client that the command may have run.
- Updated dependencies [f11c965]
- Updated dependencies [70f11a0]
- Updated dependencies [118f133]
- Updated dependencies [2f253ba]
- Updated dependencies [029f99c]
  - @libredb/provider-sdk@0.10.0

## 0.4.0

### Minor Changes

- edebfd3: An object, and an older version of one, can be saved as a file, byte for byte as the server stores it: an object with `Content-Encoding: gzip` is saved as gzip.
  The file is named after the key's last segment, and its type is the stored Content-Type, or the extension's where the server names none.
  An object replaced or deleted while it is saved ends the save as changed, so no file is ever put together from two contents; on AWS S3, a key without `s3:ListBucket` is refused the read of a deleted object instead.
  A key that can preview an object can save it; an older version takes `s3:GetObjectVersion`, as its preview does.
  An archived object, a delete marker and an object the key may not read are refused in the words of the Source tab, and an agent or MCP session is refused every object.
  The refusals of `aws s3 cp` and `aws s3api get-object` name the object's Download in Studio.
  A host whose SDK is 0.7.0 or older refuses this manifest, which offers `objects.content` and states `hasContent` and `hasContentVersions`, so a host takes this release with SDK 0.8.0 beside it.
- e7666cb: A file can be put into a bucket, on a connection that allows writes: whole up to 8 MiB, and over that in parts of 8 MiB, up to 48 GiB.
  Each file and each part goes with its SHA-256, which the server checks before it stores the bytes.
  Studio says first what becomes of an object that has the name already, and an object made, replaced or deleted after that look is not overwritten: the upload ends as changed.
  Garage checks no condition of a write, so there an object written in the moment before a file is sent whole is overwritten; an upload in parts is refused instead.
  A write whose answer is lost is reported as one that may have been stored, never as failed.
  An upload that is given up is aborted, which leaves nothing on every server measured; AWS documents that a part still on its way at an abort may stay until the upload is aborted again.
  One that Studio could not abort is found with `aws s3api list-multipart-uploads` and ended with `aws s3api abort-multipart-upload`.
  A connection that does not allow writes, or is read-only, refuses an upload before anything is sent, and the Bucket field holds for it.
  It takes `s3:PutObject` and `s3:GetObject`, and `s3:ListBucket` for a name that is not there yet.
  A host whose SDK is 0.8.0 or older refuses this manifest, which offers `objects.upload` and states `takesUpload` and `writePaths.objectUpload`, so a host takes this release with SDK 0.9.0 beside it.

### Patch Changes

- c2b68dc: A command that the console's parser refuses is answered as `refused-before-send` with the outcome `not-sent`.
  It was answered as an ordinary query error whose `outcome` read `unknown`, which tells an API client that the command may have run.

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
