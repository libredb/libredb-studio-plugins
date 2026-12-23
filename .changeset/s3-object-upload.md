---
"@libredb/provider-s3": minor
---

A file can be put into a bucket, on a connection that allows writes: whole up to 8 MiB, and over that in parts of 8 MiB, up to 78.1 GiB.
Each file and each part goes with its SHA-256, which the server checks before it stores the bytes.
Ceph finishes no upload of more than about 49 GiB, and says so only after every part was sent.
Studio says first what becomes of an object that has the name already, and an object made, replaced or deleted after that look is not overwritten: the upload ends as changed.
Garage checks no condition of a write, so there an object written in the moment before a file is sent whole is overwritten; an upload in parts is refused instead.
A write whose answer is lost is reported as one that may have been stored, never as failed.
An upload that is given up is aborted, which leaves nothing on every server measured; AWS documents that a part still on its way at an abort may stay until the upload is aborted again.
One that Studio could not abort is found with `aws s3api list-multipart-uploads` and ended with `aws s3api abort-multipart-upload`.
A connection that does not allow writes, or is read-only, refuses an upload before anything is sent, and the Bucket field holds for it.
It takes `s3:PutObject` and `s3:GetObject`, and `s3:ListBucket` for a name that is not there yet.
A host whose SDK is 0.8.0 or older refuses this manifest, which offers `objects.upload` and states `takesUpload` and `writePaths.objectUpload`, so a host takes this release with SDK 0.9.0 beside it.
